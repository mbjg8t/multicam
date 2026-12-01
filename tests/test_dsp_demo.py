import io
import unittest
from types import SimpleNamespace
from unittest.mock import patch

import numpy as np
from PIL import Image

from multicam.api.web.app import app, broker, manager


class DspDemoIntegrationTest(unittest.TestCase):
    def setUp(self):
        self.cam0 = "picamera2:/base/axi/pcie@1000120000/rp1/i2c@88000/imx708@1a"
        self.cam1 = "picamera2:/base/axi/pcie@1000120000/rp1/i2c@80000/imx708@1a"
        self.cameras = {
            camera_id: SimpleNamespace(
                id=camera_id, name="imx708", backend="picamera2",
                connected=True, metadata={"num": index},
            )
            for camera_id, index in ((self.cam0, 1), (self.cam1, 0))
        }
        self.frames = {
            self.cam0: SimpleNamespace(image=np.zeros((60, 100, 3), dtype=np.uint8)),
            self.cam1: SimpleNamespace(image=np.full((600, 1000, 3), 255, dtype=np.uint8)),
        }
        self.running = {self.cam0, self.cam1}
        for target, method, replacement in (
            (manager, "list_cameras", lambda: list(reversed(self.cameras.values()))),
            (manager, "get_camera_info", self.cameras.__getitem__),
            (broker, "get_state", lambda camera: SimpleNamespace(running=camera in self.running)),
            (broker, "get_latest", self.frames.get),
        ):
            mock = patch.object(target, method, side_effect=replacement)
            mock.start()
            self.addCleanup(mock.stop)
        self.client = app.test_client()

    def frame(self, camera, demo="raw", **kwargs):
        return self.client.get(
            "/api/dsp-demo/frame",
            query_string={"camera": camera, "demo": demo, **kwargs},
        )

    def test_pages_and_camera_ports(self):
        self.assertIn(b"DSP Demo", self.client.get("/").data)
        page = self.client.get("/dsp-demo")
        self.assertEqual(page.status_code, 200)
        self.assertIn(b'id="demo-camera"', page.data)
        self.assertIn(b"Bright-spot mask", page.data)
        cameras = self.client.get("/api/dsp-demo").json["cameras"]
        self.assertEqual([camera["id"] for camera in cameras], [self.cam0, self.cam1])
        self.assertEqual([camera["label"][:4] for camera in cameras], ["CAM0", "CAM1"])

    def test_every_demo_can_switch_live_inputs(self):
        for demo in ("raw", "edges", "night", "false-color", "bright"):
            for camera, size in ((self.cam0, (100, 60)), (self.cam1, (800, 480))):
                with self.subTest(demo=demo, camera=camera):
                    response = self.frame(camera, demo)
                    self.assertEqual(response.status_code, 200)
                    self.assertEqual(response.mimetype, "image/jpeg")
                    image = Image.open(io.BytesIO(response.data))
                    self.assertEqual(image.size, size)
                    if demo in ("raw", "bright"):
                        expected = 0 if camera == self.cam0 else 255
                        self.assertEqual(image.convert("L").getpixel((30, 30)), expected)

    def test_processing_changes_frame(self):
        source = self.frames[self.cam0].image
        source[:, :50] = 80
        source[:, 50:] = 150
        for demo in ("edges", "night", "false-color", "bright"):
            response = self.frame(self.cam0, demo, threshold=120)
            image = Image.open(io.BytesIO(response.data))
            self.assertFalse(np.array_equal(np.asarray(image.convert("RGB")), source))
        response = self.frame(self.cam0, "bright", threshold=120)
        mask = Image.open(io.BytesIO(response.data))
        self.assertEqual((mask.getpixel((25, 30)), mask.getpixel((75, 30))), (0, 255))

    def test_unavailable_cameras_and_bad_settings(self):
        self.assertEqual(self.frame("missing").status_code, 404)
        self.assertEqual(self.frame(self.cam0, "missing").status_code, 400)
        self.assertEqual(self.frame(self.cam0, "bright", threshold=256).status_code, 400)
        self.running.remove(self.cam1)
        self.assertEqual(self.frame(self.cam1).status_code, 409)
        self.assertEqual(len(self.client.get("/api/dsp-demo").json["cameras"]), 1)
        del self.frames[self.cam0]
        self.assertEqual(self.frame(self.cam0).status_code, 503)
