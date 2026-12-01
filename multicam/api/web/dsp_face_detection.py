from pathlib import Path
from threading import Lock
from time import monotonic

import numpy as np
from PIL import Image, ImageDraw, ImageOps


MODEL = Path(__file__).with_name("models") / "face_detection_yunet_2023mar.onnx"
INPUT_SIZE = (320, 320)
INFERENCE_INTERVAL = 0.125


class FaceDetectionBusy(Exception):
    """The detector is running or has reached its inference rate limit."""


class FaceDetectionUnavailable(Exception):
    """The detector model or OpenCV runtime is unavailable."""


class FaceDetection:
    def __init__(self):
        self._lock = Lock()
        self._next_inference = 0.0
        self._detector = None

    def render(self, image: Image.Image) -> Image.Image:
        if not self._lock.acquire(blocking=False):
            raise FaceDetectionBusy
        try:
            start = monotonic()
            if start < self._next_inference:
                raise FaceDetectionBusy
            self._next_inference = start + INFERENCE_INTERVAL
            return self._render(image)
        finally:
            self._lock.release()

    def _render(self, image: Image.Image) -> Image.Image:
        try:
            import cv2
        except ImportError as exc:
            raise FaceDetectionUnavailable("Face Detection requires OpenCV.") from exc

        if not MODEL.is_file():
            raise FaceDetectionUnavailable("The YuNet model is missing. Run the face demo installer.")

        image = image.convert("RGB")
        image.thumbnail((640, 640), Image.Resampling.BOX)
        scaled = ImageOps.contain(image, INPUT_SIZE, Image.Resampling.BILINEAR)
        left = (INPUT_SIZE[0] - scaled.width) // 2
        top = (INPUT_SIZE[1] - scaled.height) // 2
        canvas = Image.new("RGB", INPUT_SIZE)
        canvas.paste(scaled, (left, top))
        bgr = cv2.cvtColor(np.asarray(canvas), cv2.COLOR_RGB2BGR)

        try:
            if self._detector is None:
                self._detector = cv2.FaceDetectorYN.create(
                    str(MODEL), "", INPUT_SIZE, 0.7, 0.3, 100
                )
            _, detections = self._detector.detect(bgr)
        except (AttributeError, cv2.error) as exc:
            raise FaceDetectionUnavailable("This OpenCV build could not run the YuNet model.") from exc

        if detections is None:
            return image

        draw = ImageDraw.Draw(image)
        scale_x = image.width / scaled.width
        scale_y = image.height / scaled.height
        for x, y, width, height, *_ in detections:
            x0 = max(0, round((x - left) * scale_x))
            y0 = max(0, round((y - top) * scale_y))
            x1 = min(image.width - 1, round((x + width - left) * scale_x))
            y1 = min(image.height - 1, round((y + height - top) * scale_y))
            if x0 < x1 and y0 < y1:
                draw.rectangle((x0, y0, x1, y1), outline="#40ff80", width=2)
        return image
