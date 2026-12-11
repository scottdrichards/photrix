"""Rules the day-photo and screensaver pickers share.

classifyScreenCapture (isScreenCapture) only catches files named or marked like
screenshots. Flyers, invitations, text graphics and AI art saved from Messages,
Facebook or the web arrive as YYYYMMDD_HHMMSSmmm_iOS.jpg with no camera EXIF and
are not flagged. Teacher- or relative-shared photos of the family have no camera
EXIF either, so "no camera" alone cuts too much: such an image is kept only when
a named family member is in it.

A model without a make (some Samsung phones write that) still counts as a camera.
"""

# SQL expression, true for a row with neither camera make nor model.
NO_CAMERA_SQL = "(cameraMake IS NULL AND cameraModel IS NULL)"


def is_unattributed_saved_image(no_camera, named_people_count):
    """True for an image to skip: no camera make or model and no named person."""
    return bool(no_camera) and not named_people_count
