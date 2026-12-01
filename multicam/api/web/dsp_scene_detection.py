from threading import Lock
from time import monotonic

import numpy as np
from PIL import Image


COLORS = {
    "red": ("Red", ((0, 10), (170, 179))),
    "orange": ("Orange", ((11, 24),)),
    "yellow": ("Yellow", ((25, 35),)),
    "green": ("Green", ((36, 85),)),
    "cyan": ("Cyan", ((86, 100),)),
    "blue": ("Blue", ((101, 130),)),
    "purple": ("Purple", ((131, 155),)),
    "pink": ("Pink", ((156, 169),)),
}


class SceneDetection:
    def __init__(self):
        self._motion_lock = Lock()
        self._previous = {}
        self._qr_lock = Lock()
        self._qr_detector = None

    def render(self, image, mode, camera_id, color, threshold):
        import cv2

        image = image.convert("RGB")
        image.thumbnail((640, 640), Image.Resampling.BOX)
        rgb = np.array(image)
        if mode == "color":
            name, ranges = COLORS[color]
            hsv = cv2.cvtColor(rgb, cv2.COLOR_RGB2HSV)
            mask = np.zeros(rgb.shape[:2], dtype=np.uint8)
            for low, high in ranges:
                cv2.bitwise_or(mask, cv2.inRange(hsv, (low, 85, 45), (high, 255, 255)), dst=mask)
            count = self._draw_regions(cv2, rgb, mask, (80, 230, 255))
            result = f"{name}: {count} regions"
        elif mode == "motion":
            gray = cv2.GaussianBlur(cv2.cvtColor(rgb, cv2.COLOR_RGB2GRAY), (7, 7), 0)
            with self._motion_lock:
                now = monotonic()
                self._previous = {
                    key: value for key, value in self._previous.items()
                    if now - value[0] <= 1.5
                }
                previous = self._previous.get(camera_id)
                self._previous[camera_id] = (now, gray)
            if previous is None or previous[1].shape != gray.shape:
                return image, "Establishing motion baseline"
            delta = cv2.absdiff(gray, previous[1])
            _, mask = cv2.threshold(delta, threshold, 255, cv2.THRESH_BINARY)
            mask = cv2.dilate(mask, None, iterations=2)
            count = self._draw_regions(cv2, rgb, mask, (64, 255, 128))
            result = f"Motion: {count} regions"
        else:
            gray = cv2.cvtColor(rgb, cv2.COLOR_RGB2GRAY)
            with self._qr_lock:
                if self._qr_detector is None:
                    self._qr_detector = cv2.QRCodeDetector()
                decoded, points, _ = self._qr_detector.detectAndDecode(gray)
            if points is not None:
                cv2.polylines(rgb, [np.rint(points).astype(np.int32).reshape(-1, 2)],
                              True, (64, 255, 128), 2)
            if decoded:
                result = "QR: " + decoded[:256]
            else:
                result = "QR found, unreadable" if points is not None else "Looking for a QR code"
        return Image.fromarray(rgb), result

    @staticmethod
    def _draw_regions(cv2, rgb, mask, color):
        contours, _ = cv2.findContours(mask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
        minimum_area = max(64, mask.size * 0.001)
        count = 0
        for contour in contours:
            if cv2.contourArea(contour) >= minimum_area:
                x, y, width, height = cv2.boundingRect(contour)
                cv2.rectangle(rgb, (x, y), (x + width - 1, y + height - 1), color, 2)
                count += 1
        return count
