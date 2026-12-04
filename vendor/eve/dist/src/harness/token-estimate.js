/* Osinara: an image part counts as what the provider bills for it (DeepSeek: at most 1 024
   tokens per image, api-docs.deepseek.com/guides/vision), not as its base64 text. A photo of 300 KB
   read as 80k tokens and started a compaction on an ordinary turn (review, 4 December 2026). */
const IMAGE_PART_TOKENS = 1024;
function isImagePart(e) {
  return (
    (e.type === `image` && e.image !== void 0) ||
    ((e.type === `file` || e.type === `media` || e.type === `image-data`) &&
      typeof e.mediaType == `string` &&
      e.mediaType.startsWith(`image/`))
  );
}
function estimateTokens(e) {
  let t = 0,
    n = JSON.stringify(e, (_key, n) =>
      n !== null && typeof n == `object` && !Array.isArray(n) && isImagePart(n)
        ? ((t += 1), { ...n, data: void 0, image: void 0 })
        : n,
    );
  return n.length / 4 + t * IMAGE_PART_TOKENS;
}
export { estimateTokens };
