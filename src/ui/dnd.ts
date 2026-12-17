/** Custom MIME type used when dragging assets from the library onto timeline lanes. */
export const ASSET_MIME = 'application/x-lightcut-asset';
/** Present on drag payloads of image assets so the preview can accept images only. */
export const ASSET_IMAGE_MIME = 'application/x-lightcut-image-asset';
/**
 * Horizontal offset between the pointer and the left edge of the dragged asset card.
 * Used so a dropped clip starts where the dragged card visually starts, not where the
 * pointer happens to be inside the card.
 */
export const ASSET_GRAB_MIME = 'application/x-lightcut-asset-grab';
