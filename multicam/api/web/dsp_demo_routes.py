from __future__ import annotations

import io

from flask import Blueprint, Response, jsonify, render_template, request
from PIL import Image, ImageFilter, ImageOps


DEMOS = {
    "raw": "Original",
    "edges": "Edges",
    "night": "Night contrast",
    "false-color": "False-color night",
    "bright": "Bright-spot mask",
}

# Pi 5 RP1 camera buses correspond to the physical board connectors.
PI5_PORTS = {"/rp1/i2c@88000/": "CAM0", "/rp1/i2c@80000/": "CAM1"}


def camera_label(camera):
    for bus, port in PI5_PORTS.items():
        if camera.backend == "picamera2" and bus in camera.id:
            return f"{port} · {camera.name}"
    index = camera.metadata.get("num")
    if camera.backend == "picamera2" and index is not None:
        return f"Camera {index} · {camera.name}"
    return f"{camera.name} · {camera.id}"


def render_demo(image, mode, threshold):
    if mode == "raw":
        return image
    gray = image.convert("L")
    if mode == "edges":
        edges = gray.filter(ImageFilter.GaussianBlur(1)).filter(ImageFilter.FIND_EDGES)
        # Pillow's edge kernel leaves the input boundary pixels intact.
        if min(edges.size) <= 2:
            return Image.new("L", edges.size)
        interior = edges.crop((1, 1, edges.width - 1, edges.height - 1))
        return ImageOps.expand(interior, 1)
    if mode == "bright":
        return gray.point(lambda level: 255 if level >= threshold else 0)
    enhanced = ImageOps.equalize(gray)
    if mode == "false-color":
        return ImageOps.colorize(enhanced, "#000005", "#fcffa4", "#bc3754")
    return enhanced


def create_dsp_demo_blueprint(*, manager, broker, live_view_service):
    blueprint = Blueprint("dsp_demo", __name__)

    @blueprint.get("/dsp-demo")
    def page():
        return render_template("dsp_demo.html", demos=DEMOS)

    @blueprint.get("/api/dsp-demo")
    def cameras():
        available = [
            {"id": camera.id, "label": camera_label(camera)}
            for camera in manager.list_cameras()
            if camera.connected and broker.get_state(camera.id).running
        ]
        return jsonify(cameras=sorted(available, key=lambda camera: camera["label"]))

    @blueprint.get("/api/dsp-demo/frame")
    def frame():
        camera_id = request.args.get("camera")
        mode = request.args.get("demo", "raw")
        threshold = request.args.get("threshold", "220")
        if mode not in DEMOS:
            return jsonify(error="Unknown DSP demo"), 400
        try:
            threshold = int(threshold)
        except ValueError:
            return jsonify(error="Threshold must be an integer between 0 and 255"), 400
        if not 0 <= threshold <= 255:
            return jsonify(error="Threshold must be an integer between 0 and 255"), 400

        try:
            camera = manager.get_camera_info(camera_id)
        except KeyError:
            return jsonify(error="Unknown camera"), 404
        if not camera.connected or not broker.get_state(camera_id).running:
            return jsonify(error="Camera is not streaming"), 409
        source = broker.get_latest(camera_id)
        if source is None:
            return jsonify(error="Waiting for the first camera frame"), 503

        image = Image.fromarray(live_view_service.get_camera_preview(camera_id, source))
        image.thumbnail((800, 800), Image.Resampling.BILINEAR)
        buffer = io.BytesIO()
        render_demo(image, mode, threshold).save(buffer, "JPEG", quality=82)
        return Response(
            buffer.getvalue(), mimetype="image/jpeg", headers={"Cache-Control": "no-store"}
        )

    return blueprint
