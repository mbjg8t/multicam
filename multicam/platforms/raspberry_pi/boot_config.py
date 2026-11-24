"""Render and persist the managed Raspberry Pi camera configuration."""

import os
import shutil
import stat
import tempfile
from datetime import datetime
from difflib import unified_diff

MANAGED_BEGIN = "# BEGIN MULTICAM CAMERA CONFIGURATION"
MANAGED_END = "# END MULTICAM CAMERA CONFIGURATION"


def overlay_line(overlay, parameters):
    parts = [f"dtoverlay={overlay}"]
    parts.extend(str(key) if value is True else f"{key}={value}"
                 for key, value in parameters.items())
    return ",".join(parts)


def render_config(text, overlay_lines, camera_overlays):
    output = []
    inside_managed = False
    for line in text.splitlines():
        setting = line.split("#", 1)[0].strip()
        marker = line.strip()
        if marker == MANAGED_BEGIN and not inside_managed:
            inside_managed = True
            continue
        if marker == MANAGED_END and inside_managed:
            inside_managed = False
            continue
        if marker in (MANAGED_BEGIN, MANAGED_END):
            raise ValueError("Malformed Multicam camera configuration markers.")
        if inside_managed:
            continue
        key, _, value = setting.partition("=")
        if key.strip() == "camera_auto_detect":
            continue
        if key.strip() == "dtoverlay":
            overlay = value.split(",", 1)[0].strip().lower()
            if overlay in camera_overlays:
                output.append(f"# multicam-replaced: {marker}")
                continue
        output.append(line)
    if inside_managed:
        raise ValueError("Missing end marker for the Multicam camera configuration.")
    while output and not output[-1].strip():
        output.pop()
    if not output or output[-1].strip() != "[all]":
        output.extend(["", "[all]"])
    output.extend(["", MANAGED_BEGIN, "camera_auto_detect=0", *overlay_lines, MANAGED_END])
    return "\n".join(output) + "\n"


def write_config(path, overlay_lines, camera_overlays):
    if not stat.S_ISREG(path.lstat().st_mode):
        raise ValueError(f"Expected a regular boot config file at {path}.")
    original = path.read_text(encoding="utf-8")
    updated = render_config(original, overlay_lines, camera_overlays)
    timestamp = datetime.now().strftime("%Y%m%d-%H%M%S-%f")
    backup = path.with_name(f"{path.name}.multicam-{timestamp}.bak")
    shutil.copy2(path, backup)
    if os.name == "posix":
        with backup.open("rb") as saved:
            os.fsync(saved.fileno())
    pending = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="w", encoding="utf-8", newline="\n", dir=path.parent,
            prefix=".multicam-config-", delete=False,
        ) as stream:
            pending = stream.name
            stream.write(updated)
            stream.flush()
            os.chmod(pending, stat.S_IMODE(path.stat().st_mode))
            os.fsync(stream.fileno())
        if path.read_text(encoding="utf-8") != original:
            raise ValueError("Boot configuration changed during Apply. Retry the selection.")
        os.replace(pending, path)
    finally:
        if pending is not None and os.path.exists(pending):
            os.unlink(pending)
    if os.name == "posix":
        directory = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
    verified = path.read_bytes()
    if verified != updated.encode("utf-8"):
        raise ValueError(f"Boot configuration readback failed. Backup: {backup}")
    saved = verified.decode("utf-8").splitlines()
    start = saved.index(MANAGED_BEGIN)
    end = saved.index(MANAGED_END, start)
    return {
        "path": str(path),
        "backup_path": str(backup),
        "camera_auto_detect": saved[start + 1],
        "overlays": saved[start + 2:end],
        "diff": list(unified_diff(original.splitlines(), saved, n=0))[2:],
    }
