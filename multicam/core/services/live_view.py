from __future__ import annotations

import numpy as np

from multicam.core.cameras import CameraManager, FrameBroker
from multicam.core.imaging import Compositor
from multicam.core.state import AlignmentStateStore, ViewStateStore


class LiveViewService:
    def __init__(
        self,
        manager: CameraManager,
        broker: FrameBroker,
        state: ViewStateStore,
        alignment_state: AlignmentStateStore | None = None,
        orientation_store=None,
        dsp_service=None,
    ):
        self.manager = manager
        self.broker = broker
        self.state = state
        self.alignment_state = alignment_state
        self.orientation_store = orientation_store
        self.dsp_service = dsp_service
        self.compositor = Compositor()

    def get_composite(self, frame_overrides=None):
        view_state = self.state.get()
        frame_overrides = frame_overrides or {}

        if not view_state.layers:
            return None

        alignment = (
            self.alignment_state.get()
            if self.alignment_state is not None
            else None
        )
        frames = {}

        # Retrieve all layer frames, including disabled layers. The compositor
        # may use the first available layer to preserve output canvas geometry
        # while that layer is hidden.
        for layer in view_state.layers:
            frame = frame_overrides.get(layer.camera_id)

            if frame is None:
                frame = (
                    self.dsp_service.get_frame(layer.camera_id)
                    if self.dsp_service is not None
                    else self.broker.get_latest(layer.camera_id)
                )

            if frame is not None:
                frames[layer.camera_id] = frame

        if (
            alignment is not None
            and alignment.reference_camera_id
            and alignment.reference_camera_id not in frames
        ):
            reference_frame = frame_overrides.get(
                alignment.reference_camera_id
            ) or self.broker.get_latest(alignment.reference_camera_id)

            if reference_frame is not None:
                frames[alignment.reference_camera_id] = reference_frame

        registrations = (
            self.alignment_state.accepted_transforms()
            if self.alignment_state is not None
            else None
        )
        orientations = (
            self.orientation_store.snapshot()
            if self.orientation_store is not None
            else None
        )

        return self.compositor.compose(
            frames,
            view_state,
            registrations=registrations,
            orientations=orientations,
            reference_camera_id=(
                alignment.reference_camera_id
                if alignment is not None
                else None
            ),
        )

    def get_side_by_side(self, camera_ids):
        """Place two oriented camera previews next to each other at native size."""
        previews = []
        for camera_id in camera_ids:
            frame = (
                self.dsp_service.get_frame(camera_id)
                if self.dsp_service is not None
                else self.broker.get_latest(camera_id)
            )
            if frame is None:
                return None
            previews.append(self.get_camera_preview(camera_id, frame))

        left, right = previews
        height = max(left.shape[0], right.shape[0])
        left_width = left.shape[1]
        image = np.zeros((height, left_width + right.shape[1], 3), dtype=np.uint8)
        for preview, x in ((left, 0), (right, left_width)):
            rows, columns = preview.shape[:2]
            y = (height - rows) // 2
            image[y:y + rows, x:x + columns] = preview
        return image

    def get_camera_display(self, camera_id, frame):
        """Render a camera with the same geometry used by the main view."""
        view_state = self.state.get()
        layer = next(
            (item for item in view_state.layers if item.camera_id == camera_id),
            None,
        )

        if layer is not None and layer.enabled:
            return self.get_composite(frame_overrides={camera_id: frame})

        orientation = (
            self.orientation_store.get(camera_id)
            if self.orientation_store is not None
            else None
        )
        return self.compositor.orient_display_image(frame.image, orientation)

    def get_camera_preview(self, camera_id, frame):
        """Render one camera with display orientation and no other layers."""
        orientation = (
            self.orientation_store.get(camera_id)
            if self.orientation_store is not None
            else None
        )
        return self.compositor.orient_display_image(frame.image, orientation)
