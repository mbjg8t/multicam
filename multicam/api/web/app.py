from __future__ import annotations

import logging
import io
import os
import socket
import subprocess
from pathlib import Path
import time
import atexit

from flask import Flask, Response, jsonify, render_template, request
from PIL import Image

from multicam.core.cameras import CameraManager, FrameBroker
from multicam.core.provisioning import CameraProvisioningService
from multicam.core.services import (
    AlignmentService,
    CameraOrientationStore,
    CameraProfileStore,
    FocusService,
    LiveViewService,
    DspService,
    MtfService,
    MtfHistoryStore,
)
from multicam.core.imaging import DspPipelineStore
from multicam.core.state import (
    AlignmentStateStore,
    CameraOrientation,
    CameraLayer,
    ViewStateStore,
)
from multicam.platforms.raspberry_pi import RaspberryPiCameraProvisioner
from multicam.platforms.raspberry_pi.camera_provisioning import BOOT_CONFIG, OVERLAY_WRITER

from .backend_loader import register_available_backends
from .alignment_routes import create_alignment_blueprint
from .focus_routes import create_focus_blueprint
from .dsp_routes import create_dsp_blueprint
from .dsp_demo_routes import create_dsp_demo_blueprint
from .mtf_routes import create_mtf_blueprint


logging.getLogger("werkzeug").setLevel(logging.ERROR)

app = Flask(__name__)

manager = CameraManager()
backend_load_results = register_available_backends(
    manager,
    app.logger,
)

broker = FrameBroker()
state = ViewStateStore()
alignment_state = AlignmentStateStore()
orientation_store = CameraOrientationStore()
dsp_store = DspPipelineStore()
dsp_service = DspService(
    broker=broker,
    store=dsp_store,
)
alignment_service = AlignmentService(
    broker=broker,
    state=alignment_state,
    orientation_store=orientation_store,
)

service = LiveViewService(
    manager=manager,
    broker=broker,
    state=state,
    alignment_state=alignment_state,
    orientation_store=orientation_store,
    dsp_service=dsp_service,
)
focus_service = FocusService(
    broker=broker,
    orientation_store=orientation_store,
    compositor=service.compositor,
)
mtf_service = MtfService(
    broker=broker,
    orientation_store=orientation_store,
)
mtf_history = MtfHistoryStore()

pi_config_path = os.environ.get(
    "MULTICAM_PI_CONFIG",
    "/boot/firmware/config.txt",
)

legacy_provisioning_write_enabled = (
    Path(pi_config_path) != BOOT_CONFIG
    and os.environ.get("MULTICAM_ALLOW_PROVISIONING_WRITE") == "1"
)
provisioning_apply_enabled = (
    OVERLAY_WRITER.is_file() if Path(pi_config_path) == BOOT_CONFIG
    else legacy_provisioning_write_enabled
)

provisioning_service = CameraProvisioningService(
    manager=manager,
    provisioner=RaspberryPiCameraProvisioner(
        config_path=pi_config_path,
    ),
)



profile_store = CameraProfileStore()

app.register_blueprint(create_alignment_blueprint(
    manager=manager,
    broker=broker,
    alignment_state=alignment_state,
    alignment_service=alignment_service,
    compositor=service.compositor,
    orientation_store=orientation_store,
))
app.register_blueprint(create_focus_blueprint(
    manager=manager,
    broker=broker,
    focus_service=focus_service,
))
app.register_blueprint(create_dsp_blueprint(
    manager=manager,
    broker=broker,
    dsp_service=dsp_service,
    dsp_store=dsp_store,
    live_view_service=service,
))
app.register_blueprint(create_dsp_demo_blueprint(
    manager=manager,
    broker=broker,
    live_view_service=service,
))
app.register_blueprint(create_mtf_blueprint(
    manager=manager,
    broker=broker,
    mtf_service=mtf_service,
    compositor=service.compositor,
    history_store=mtf_history,
))
atexit.register(dsp_service.stop_all)


def _read_camera_profiles():
    profiles, errors = profile_store.list_profiles()

    for path, error in errors:
        app.logger.warning(
            "Unable to read camera profile %s: %s",
            path,
            error,
        )

    return profiles


def initialize():
    cameras = manager.discover()

    if not cameras:
        app.logger.warning("No cameras discovered")
        return

    opened = []

    for info in cameras:
        # Boson UVC capture is opened on demand when the operator adds it as a
        # layer. Opening every discovered Boson during application startup can
        # reset affected firmware even when the operator never selected it.
        if info.backend == "boson":
            app.logger.info(
                "Boson camera %s discovered; deferring open until selected",
                info.name,
            )
            continue
        try:
            device = manager.open(info.id)
            broker.add_camera(device)
            opened.append(info)
        except Exception:
            app.logger.exception(
                "Unable to open camera %s [%s]",
                info.name,
                info.backend,
            )

    if not opened:
        app.logger.error(
            "Cameras were discovered, but none could be opened"
        )
        return

    # Temporary startup default only. Until camera role/user metadata is
    # persisted, Picamera2 is our best available indication of the visible
    # camera. If none exists, use the first successfully opened camera.
    visible = next(
        (c for c in opened if c.backend == "picamera2"),
        opened[0],
    )

    state.add_layer(
        CameraLayer(
            camera_id=visible.id,
            opacity=1.0,
            z_order=0,
        )
    )

    alignment_target = next(
        (camera for camera in opened if camera.id != visible.id),
        None,
    )

    if alignment_target is not None:
        alignment_state.select(
            visible.id,
            alignment_target.id,
        )

    broker.start_all()


def serialize_state():
    current = state.get()

    return {
        "layers": [
            {
                "camera_id": layer.camera_id,
                "enabled": layer.enabled,
                "opacity": layer.opacity,
                "display_mode": layer.display_mode,
                "z_order": layer.z_order,
                "transform": {
                    "x": layer.transform.x,
                    "y": layer.transform.y,
                    "scale_x": layer.transform.scale_x,
                    "scale_y": layer.transform.scale_y,
                    "rotation_deg": layer.transform.rotation_deg,
                },
            }
            for layer in current.layers
        ],
    }


def serialize_provisioning():
    snapshot = provisioning_service.inspect()

    return {
        "platform": snapshot.platform,
        "platform_model": snapshot.platform_model,
        "camera_auto_detect": snapshot.camera_auto_detect,
        "pending_changes": snapshot.pending_changes,
        "reboot_required": snapshot.reboot_required,
        "apply_enabled": provisioning_apply_enabled,
        "errors": snapshot.errors,
        "ports": [
            {
                "id": port.id,
                "name": port.name,
                "description": port.description,
                "selected_sensor_id": port.selected_sensor_id,
                "runtime_model": port.runtime_model,
                "runtime_path": port.runtime_path,
            }
            for port in snapshot.ports
        ],
        "sensor_options": [
            {
                "id": sensor.id,
                "name": sensor.name,
                "model": sensor.model,
                "focus_type": sensor.focus_type,
                "metadata": sensor.metadata,
            }
            for sensor in snapshot.sensor_options
        ],
        "proposed_changes": [
            {
                "action": change.action,
                "description": change.description,
                "overlay": change.overlay,
                "parameters": change.parameters,
                "reboot_required": change.reboot_required,
                "metadata": change.metadata,
            }
            for change in snapshot.proposed_changes
        ],
        "entries": [
            {
                "status": entry.status.value,
                "message": entry.message,
                "runtime": (
                    {
                        "runtime_id": entry.runtime.runtime_id,
                        "backend": entry.runtime.backend,
                        "name": entry.runtime.name,
                        "model": entry.runtime.model,
                        "connected": entry.runtime.connected,
                        "runtime_number": entry.runtime.runtime_number,
                        "runtime_path": entry.runtime.runtime_path,
                        "rotation": entry.runtime.rotation,
                    }
                    if entry.runtime is not None
                    else None
                ),
                "configured": (
                    {
                        "overlay": entry.configured.overlay,
                        "parameters": entry.configured.parameters,
                        "port_hint": entry.configured.port_hint,
                        "line_number": entry.configured.line_number,
                    }
                    if entry.configured is not None
                    else None
                ),
            }
            for entry in snapshot.entries
        ],
    }


@app.route("/")
def index():
    return render_template("index.html")


@app.route("/cameras")
def cameras_page():
    return render_template("cameras.html", can_shutdown=is_raspberry_pi())


def is_raspberry_pi():
    try:
        return b"Raspberry Pi" in Path("/proc/device-tree/model").read_bytes()
    except OSError:
        return False


@app.post("/api/hardware/poweroff")
def poweroff_pi():
    if not is_raspberry_pi():
        return jsonify(error="Shutdown is available only on Raspberry Pi."), 400
    if not request.is_json or request.get_json(silent=True) != {"confirm": "poweroff"}:
        return jsonify(error="Shutdown confirmation required."), 400
    try:
        subprocess.run(["sudo", "-n", "/usr/bin/systemctl", "--no-block", "poweroff"],
                       check=True, capture_output=True, timeout=5)
    except subprocess.CalledProcessError:
        return jsonify(error="Power-off denied or unavailable. Check the Multicam user's sudo permission for systemctl --no-block poweroff."), 503
    except (OSError, subprocess.TimeoutExpired):
        return jsonify(error="Could not confirm power-off. Check the Pi before disconnecting power."), 503
    return jsonify(accepted=True), 202


@app.route("/api/cameras")
def cameras_api():
    return jsonify([
        {
            "id": c.id,
            "backend": c.backend,
            "name": c.name,
            "model": c.model,
            "vendor": c.vendor,
            "serial": c.serial,
            "connected": c.connected,
        }
        for c in manager.list_cameras()
    ])


@app.route("/api/backends")
def backends_api():
    discovery_errors = manager.backend_errors

    return jsonify([
        {
            "name": result.name,
            "loaded": result.loaded,
            "load_error": result.error,
            "discovery_error": discovery_errors.get(result.name),
        }
        for result in backend_load_results
    ])


@app.route(
    "/api/camera-profiles",
    methods=["GET"],
)
def camera_profiles_api():
    return jsonify({
        "profiles": _read_camera_profiles(),
    })


@app.route(
    "/api/camera-profiles",
    methods=["POST"],
)
def save_camera_profile_api():
    data = request.get_json(silent=True) or {}

    name = str(data.get("name", "")).strip()
    camera_id = data.get("camera_id")

    if not name:
        return jsonify({
            "error": "Profile name is required"
        }), 400

    if not camera_id:
        return jsonify({
            "error": "camera_id is required"
        }), 400

    device = manager.get_device(camera_id)

    if device is None:
        return jsonify({
            "error": "Camera is not open"
        }), 404

    try:
        info = manager.get_camera_info(camera_id)
    except KeyError:
        return jsonify({
            "error": "Unknown camera"
        }), 404

    controls = {}

    for capability in device.get_capabilities():
        if not capability.writable:
            continue

        if capability.metadata.get("profile_persistent") is False:
            continue

        # Most profile controls must be safe to change while streaming.
        # A capability can explicitly opt in to profile restoration through
        # the broker's stopped-stream reconfiguration path.
        if (
            capability.metadata.get("requires_stream_restart")
            and not capability.metadata.get("profile_safe")
        ):
            continue

        try:
            controls[capability.id] = (
                device.get_control(capability.id)
            )
        except Exception:
            app.logger.exception(
                "Unable to read camera control %s:%s",
                camera_id,
                capability.id,
            )

    profile = {
        "name": name,
        "camera": {
            "vendor": info.vendor,
            "model": info.model,
            "backend": info.backend,
        },
        "controls": controls,
        "orientation": orientation_store.get(camera_id).as_dict(),
    }

    try:
        profile_store.save(name, profile)

    except (OSError, ValueError) as exc:
        return jsonify({
            "error": str(exc)
        }), 400

    return jsonify({
        "success": True,
        "profile": profile,
    })


@app.route(
    "/api/camera-profiles/<path:profile_name>/load",
    methods=["POST"],
)
def load_camera_profile_api(profile_name):
    data = request.get_json(silent=True) or {}
    camera_id = data.get("camera_id")

    if not camera_id:
        return jsonify({
            "error": "camera_id is required"
        }), 400

    device = manager.get_device(camera_id)

    if device is None:
        return jsonify({
            "error": "Camera is not open"
        }), 404

    try:
        profile = profile_store.load(profile_name)

    except FileNotFoundError:
        return jsonify({
            "error": "Profile not found"
        }), 404

    except (OSError, ValueError) as exc:
        return jsonify({
            "error": str(exc)
        }), 400

    capabilities = {
        capability.id: capability
        for capability in device.get_capabilities()
    }

    applied = []
    skipped = []
    errors = []
    orientation_applied = False
    restart_controls = []

    for control_id, value in (
        profile.get("controls", {}).items()
    ):
        capability = capabilities.get(control_id)

        if capability is None:
            skipped.append({
                "control_id": control_id,
                "reason": "Unsupported by this camera",
            })
            continue

        if not capability.writable:
            skipped.append({
                "control_id": control_id,
                "reason": "Read only",
            })
            continue

        if capability.metadata.get("profile_persistent") is False:
            skipped.append({
                "control_id": control_id,
                "reason": "Transient control",
            })
            continue

        if capability.metadata.get(
            "requires_stream_restart"
        ):
            if capability.metadata.get("profile_safe"):
                restart_controls.append((control_id, value))
                continue

            skipped.append({
                "control_id": control_id,
                "reason": "Requires stream restart",
            })
            continue

        try:
            device.set_control(
                control_id,
                value,
            )

            applied.append(control_id)

        except Exception as exc:
            errors.append({
                "control_id": control_id,
                "error": str(exc),
            })

    if restart_controls:
        try:
            def apply_restart_controls(restart_device):
                for control_id, value in restart_controls:
                    restart_device.set_control(control_id, value)

            broker.reconfigure(camera_id, apply_restart_controls)
            applied.extend(
                control_id
                for control_id, _ in restart_controls
            )
            alignment_service.clear_frozen()
            alignment_state.reset()
        except Exception as exc:
            for control_id, _ in restart_controls:
                errors.append({
                    "control_id": control_id,
                    "error": str(exc),
                })

    orientation_data = profile.get("orientation")

    if orientation_data is not None:
        try:
            orientation_store.set(
                camera_id,
                CameraOrientation(
                    rotation_deg=int(
                        orientation_data.get("rotation_deg", 0)
                    ),
                    flip_horizontal=bool(
                        orientation_data.get("flip_horizontal", False)
                    ),
                    flip_vertical=bool(
                        orientation_data.get("flip_vertical", False)
                    ),
                ),
            )
            alignment_service.clear_frozen()
            alignment_state.reset()
            orientation_applied = True
        except (AttributeError, TypeError, ValueError, OSError) as exc:
            errors.append({
                "control_id": "orientation",
                "error": str(exc),
            })

    return jsonify({
        "success": len(errors) == 0,
        "profile": profile.get(
            "name",
            profile_name,
        ),
        "applied": applied,
        "skipped": skipped,
        "errors": errors,
        "orientation_applied": orientation_applied,
    })


@app.route(
    "/api/camera-profiles/<path:profile_name>",
    methods=["DELETE"],
)
def delete_camera_profile_api(profile_name):
    try:
        if not profile_store.delete(profile_name):
            return jsonify({
                "error": "Profile not found"
            }), 404

    except (OSError, ValueError) as exc:
        return jsonify({
            "error": str(exc)
        }), 400

    return jsonify({
        "success": True,
    })


@app.route(
    "/api/cameras/<path:camera_id>/capabilities"
)
def camera_capabilities_api(camera_id):
    device = manager.get_device(camera_id)

    if device is None:
        return jsonify({
            "error": "Camera is not open"
        }), 404

    try:
        capabilities = device.get_capabilities()
    except Exception as exc:
        app.logger.exception(
            "Unable to read capabilities for camera %s",
            camera_id,
        )
        return jsonify({"error": str(exc)}), 500

    result = []

    for capability in capabilities:
        current_value = capability.value

        if capability.readable:
            try:
                current_value = device.get_control(capability.id)
            except Exception:
                app.logger.debug(
                    "Unable to read camera control %s:%s",
                    camera_id,
                    capability.id,
                    exc_info=True,
                )

        result.append({
            "id": capability.id,
            "name": capability.name,
            "type": capability.type,
            "readable": capability.readable,
            "writable": capability.writable,
            "value": capability.value,
            "current_value": current_value,
            "minimum": capability.minimum,
            "maximum": capability.maximum,
            "step": capability.step,
            "choices": capability.choices,
            "units": capability.units,
            "metadata": capability.metadata,
        })

    return jsonify({
        "camera_id": camera_id,
        "capabilities": result,
    })


@app.route(
    "/api/cameras/<path:camera_id>/orientation",
    methods=["GET", "PATCH"],
)
def camera_orientation_api(camera_id):
    known_ids = {
        camera.id
        for camera in manager.list_cameras()
    }

    if camera_id not in known_ids:
        return jsonify({"error": "Unknown camera"}), 404

    if request.method == "GET":
        return jsonify({
            "camera_id": camera_id,
            "orientation": orientation_store.get(camera_id).as_dict(),
        })

    data = request.get_json(silent=True) or {}

    try:
        orientation = CameraOrientation(
            rotation_deg=int(data.get("rotation_deg", 0)),
            flip_horizontal=bool(data.get("flip_horizontal", False)),
            flip_vertical=bool(data.get("flip_vertical", False)),
        )
        orientation_store.set(camera_id, orientation)
    except (TypeError, ValueError, OSError) as exc:
        return jsonify({"error": str(exc)}), 400

    # Orientation changes the coordinate system used by registration.
    alignment_service.clear_frozen()
    alignment_state.reset()

    return jsonify({
        "camera_id": camera_id,
        "orientation": orientation.as_dict(),
        "alignment_reset": True,
    })


@app.route(
    "/api/cameras/<path:camera_id>/preview-resolution",
    methods=["POST"],
)
def camera_preview_resolution_api(camera_id):
    device = manager.get_device(camera_id)

    if device is None:
        return jsonify({"error": "Camera is not open"}), 404

    data = request.get_json(silent=True) or {}
    resolution = data.get("resolution")

    if not isinstance(resolution, str):
        return jsonify({
            "error": "resolution must be a WIDTHxHEIGHT string"
        }), 400

    capability = next(
        (
            item
            for item in device.get_capabilities()
            if item.id == "preview_resolution"
        ),
        None,
    )

    if (
        capability is None
        or not capability.writable
        or not capability.metadata.get("requires_stream_restart")
    ):
        return jsonify({
            "error": "This camera has no switchable preview resolution"
        }), 400

    if capability.choices and resolution not in capability.choices:
        return jsonify({"error": "Unsupported preview resolution"}), 400

    try:
        broker.reconfigure(
            camera_id,
            lambda restart_device: restart_device.set_control(
                "preview_resolution",
                resolution,
            ),
        )
    except Exception as exc:
        app.logger.exception(
            "Unable to change preview resolution for %s",
            camera_id,
        )
        return jsonify({"error": str(exc)}), 500

    alignment_service.clear_frozen()
    alignment_state.reset()

    return jsonify({
        "camera_id": camera_id,
        "resolution": resolution,
        "stream_restarting": True,
        "alignment_reset": True,
    })


@app.route(
    "/api/cameras/<path:camera_id>/controls",
    methods=["POST"],
)
def camera_controls_api(camera_id):
    device = manager.get_device(camera_id)

    if device is None:
        return jsonify({
            "error": "Camera is not open"
        }), 404

    data = request.get_json(force=True)
    control_id = data.get("control_id")

    if not control_id:
        return jsonify({
            "error": "control_id is required"
        }), 400

    capabilities = {
        capability.id: capability
        for capability in device.get_capabilities()
    }

    capability = capabilities.get(control_id)

    if capability is None:
        return jsonify({
            "error": "Unknown camera control"
        }), 404

    if not capability.writable:
        return jsonify({
            "error": "Camera control is read-only"
        }), 400

    value = data.get("value")

    try:
        device.set_control(control_id, value)
        current_value = (
            device.get_control(control_id)
            if capability.readable
            else value
        )
    except Exception as exc:
        app.logger.exception(
            "Unable to set camera control %s:%s",
            camera_id,
            control_id,
        )
        return jsonify({"error": str(exc)}), 500

    return jsonify({
        "camera_id": camera_id,
        "control_id": control_id,
        "value": current_value,
    })


@app.route("/api/state")
def state_api():
    return jsonify(serialize_state())


@app.route("/api/hardware")
def hardware_api():
    return jsonify(serialize_provisioning())


def serialize_provisioning_change(change):
    return {
        "action": change.action,
        "description": change.description,
        "overlay": change.overlay,
        "parameters": change.parameters,
        "reboot_required": change.reboot_required,
        "metadata": change.metadata,
    }


@app.route("/api/hardware/plan", methods=["POST"])
def hardware_plan_api():
    data = request.get_json(silent=True) or {}
    selections = data.get("ports")
    if not isinstance(selections, dict):
        return jsonify({"error": "A ports object is required."}), 400

    try:
        changes = provisioning_service.plan_ports(selections)
    except (TypeError, ValueError, NotImplementedError) as exc:
        return jsonify({"error": str(exc)}), 400

    return jsonify({
        "changes": [serialize_provisioning_change(change) for change in changes],
        "reboot_required": any(change.reboot_required for change in changes),
    })


@app.route("/api/hardware/apply", methods=["POST"])
def hardware_apply_api():
    if not provisioning_apply_enabled:
        return jsonify({
            "success": False,
            "error": (
                "Camera overlay writes are disabled. On the Pi, run "
                "sudo bash tools/hardware/install_camera_overlay_writer.sh "
                "from the Multicam checkout, then restart Multicam."
            ),
        }), 403

    data = request.get_json(silent=True) or {}
    if not isinstance(data, dict):
        return jsonify({"success": False, "error": "Invalid camera selections."}), 400
    selections = data.get("ports")
    if selections is not None:
        if not isinstance(selections, dict):
            return jsonify({"success": False, "error": "Invalid ports object."}), 400
        try:
            changes = provisioning_service.plan_ports(selections)
        except (TypeError, ValueError, NotImplementedError) as exc:
            return jsonify({"success": False, "error": str(exc)}), 400
    else:
        if not legacy_provisioning_write_enabled:
            return jsonify({
                "success": False,
                "error": "Submit the selected sensors for both CAM0 and CAM1.",
            }), 400
        snapshot = provisioning_service.inspect()
        changes = snapshot.proposed_changes

    if not changes:
        return jsonify({
            "success": True,
            "applied_changes": [],
            "skipped_changes": [],
            "backup_path": None,
            "reboot_required": False,
            "errors": [],
        })

    result = provisioning_service.apply(
        changes
    )

    return jsonify({
        "success": result.success,
        "applied_changes": [
            serialize_provisioning_change(change)
            for change in result.applied_changes
        ],
        "skipped_changes": [
            serialize_provisioning_change(change)
            for change in result.skipped_changes
        ],
        "backup_path": result.backup_path,
        "reboot_required": result.reboot_required,
        "errors": result.errors,
        "config_report": result.config_report,
    }), (200 if result.success else 500)


@app.route("/api/layers", methods=["POST"])
def add_layer_api():
    data = request.get_json(force=True)

    camera_id = data.get("camera_id")
    opacity = float(data.get("opacity", 0.5))

    known_ids = {
        camera.id
        for camera in manager.list_cameras()
    }

    if camera_id not in known_ids:
        return jsonify({"error": "Unknown camera"}), 404

    current = state.get()

    if any(
        layer.camera_id == camera_id
        for layer in current.layers
    ):
        return jsonify({
            "error": "Camera is already a layer"
        }), 400

    if manager.get_device(camera_id) is None:
        try:
            device = manager.open(camera_id)
            broker.add_camera(device)
            broker.start(camera_id)
        except Exception as exc:
            app.logger.exception("Unable to start selected camera %s", camera_id)
            return jsonify({
                "error": f"Unable to start camera: {exc}"
            }), 500

    next_z = max(
        (layer.z_order for layer in current.layers),
        default=-1,
    ) + 1

    state.add_layer(
        CameraLayer(
            camera_id=camera_id,
            opacity=opacity,
            z_order=next_z,
        )
    )

    return jsonify(serialize_state())


@app.route(
    "/api/layers/<path:camera_id>",
    methods=["PATCH"],
)
def update_layer_api(camera_id):
    data = request.get_json(force=True)

    try:
        state.update_layer(
            camera_id,
            enabled=data.get("enabled"),
            opacity=data.get("opacity"),
        )
    except KeyError:
        return jsonify({"error": "Layer not found"}), 404

    return jsonify(serialize_state())


@app.route(
    "/api/layers/<path:camera_id>",
    methods=["DELETE"],
)
def remove_layer_api(camera_id):
    state.remove_layer(camera_id)
    return jsonify(serialize_state())


def live_image_provider():
    camera_ids = request.args.getlist("camera")
    if len(camera_ids) != 2 or len(set(camera_ids)) != 2:
        return service.get_composite
    return lambda: service.get_side_by_side(camera_ids)


@app.route("/api/live/capture")
def live_capture_api():
    """Download the selected live view as a JPEG without freezing it."""
    image = live_image_provider()()
    if image is None:
        return jsonify({"error": "No live composite is available"}), 404

    buffer = io.BytesIO()
    Image.fromarray(image).save(buffer, format="JPEG", quality=94)
    filename = time.strftime("multicam-%Y%m%d-%H%M%S.jpg")
    return Response(
        buffer.getvalue(),
        mimetype="image/jpeg",
        headers={
            "Content-Disposition": f'attachment; filename="{filename}"',
            "Cache-Control": "no-store",
        },
    )


@app.route("/stream")
def stream():
    get_image = live_image_provider()

    def generate():
        while True:
            image = get_image()

            if image is None:
                time.sleep(0.05)
                continue

            buffer = io.BytesIO()

            preview = Image.fromarray(image)
            preview.thumbnail((1600, 900), Image.Resampling.BOX)
            preview.save(buffer, format="JPEG", quality=75)

            jpg = buffer.getvalue()

            yield (
                b"--frame\r\n"
                b"Content-Type: image/jpeg\r\n\r\n"
                + jpg
                + b"\r\n"
            )

            time.sleep(0.03)

    return Response(
        generate(),
        mimetype=(
            "multipart/x-mixed-replace;"
            " boundary=frame"
        ),
    )


@app.route("/api/streams")
def streams_api():
    result = []

    for camera in manager.list_cameras():
        stream_state = broker.get_state(camera.id)
        frame = broker.get_latest(camera.id)

        item = {
            "id": camera.id,
            "backend": camera.backend,
            "name": camera.name,
            "running": stream_state.running,
            "frame_count": stream_state.frame_count,
            "last_error": stream_state.last_error,
            "has_frame": frame is not None,
        }

        if frame is not None:
            item.update({
                "frame_number": frame.frame_number,
                "width": frame.width,
                "height": frame.height,
                "pixel_format": frame.pixel_format,
                "dtype": str(frame.image.dtype),
                "min": int(frame.image.min()),
                "max": int(frame.image.max()),
            })

        result.append(item)

    return jsonify(result)


def discover_local_ipv4_addresses() -> list[str]:
    """Return usable local IPv4 addresses without platform shell commands."""
    addresses: set[str] = set()

    try:
        for item in socket.getaddrinfo(
            socket.gethostname(),
            None,
            family=socket.AF_INET,
        ):
            addresses.add(item[4][0])
    except OSError:
        pass

    # UDP connect selects the interface that would carry normal LAN traffic;
    # it does not send a packet or require the destination to answer.
    probe = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        probe.connect(("192.0.2.1", 9))
        addresses.add(probe.getsockname()[0])
    except OSError:
        pass
    finally:
        probe.close()

    return sorted(
        address
        for address in addresses
        if address and not address.startswith("127.")
    )


def startup_urls(
    host: str,
    port: int,
    local_addresses: list[str] | None = None,
) -> list[str]:
    if host not in {"0.0.0.0", "::"}:
        display_host = (
            "localhost"
            if host in {"127.0.0.1", "::1"}
            else host
        )
        return [f"http://{display_host}:{port}"]

    addresses = local_addresses
    if addresses is None:
        addresses = discover_local_ipv4_addresses()
    return [
        f"http://localhost:{port}",
        *(f"http://{address}:{port}" for address in addresses),
    ]


def print_startup_addresses(host: str, port: int) -> None:
    urls = startup_urls(host, port)
    print("\nMulticam is ready. Open one of these addresses:", flush=True)
    for url in urls:
        print(f"  {url}", flush=True)
    print(f"Listening on {host}:{port}\n", flush=True)


def main():
    initialize()

    host = os.environ.get("MULTICAM_HOST", "0.0.0.0")
    port = int(os.environ.get("MULTICAM_PORT", "5000"))
    print_startup_addresses(host, port)

    try:
        app.run(
            host=host,
            port=port,
            threaded=True,
        )
    finally:
        broker.stop_all()
        manager.close_all()


if __name__ == "__main__":
    main()
