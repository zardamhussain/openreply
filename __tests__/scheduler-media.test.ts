import { it, expect } from "vitest";
import { mediaTypeFromUrl, publicMediaUrl, videoThumbnailUrl, validatePublicationContent } from "@/lib/scheduler/media";

it("preserves query parameters for public HTTPS assets", () => {
  const url = "https://cdn.example.com/photo.jpg?token=signed%2Furl";
  expect(publicMediaUrl(url)).toBe(url);
});
it.each([
  "scheduler/ws/photo.jpg", "http://cdn.example.com/photo.jpg",
  "https://user:secret@cdn.example.com/file", "https://localhost",
  "https://metadata.internal", "https://camera.local.", "https://127.1",
  "https://[::1]", "https://[::ffff:127.0.0.1]", "https://10.1.2.3",
])("rejects unsupported media address %s", (url) => {
  expect(() => publicMediaUrl(url)).toThrow("public HTTPS");
});
it("enforces platform and provider media requirements", () => {
  const image = { mimeType: "image/png" };
  expect(() => validatePublicationContent("INSTAGRAM", "caption", [])).toThrow("requires");
  expect(() => validatePublicationContent("THREADS", "hello", [])).not.toThrow();
  expect(() => validatePublicationContent("INSTAGRAM", "", [image])).toThrow("JPEG");
  expect(() => validatePublicationContent("INSTAGRAM", "", [image], "ZERNIO")).not.toThrow();
  expect(() => validatePublicationContent("THREADS", "", Array(21).fill(image))).toThrow("20");
});

it.each([
  ["PHOTO.JPEG?token=abc", "image/jpeg"],
  ["frame.png#preview", "image/png"],
  ["movie.MP4?name=photo.jpg", "video/mp4"],
  ["asset?name=photo.jpg", undefined],
])("detects media format from the filename in %s", (path, expected) => {
  expect(mediaTypeFromUrl("https://cdn.example.com/" + path)).toBe(expected);
});

it("requires a public image link for video covers and preserves signed URLs", () => {
  for (const value of [undefined, "", "http://cdn.example.com/image.jpg", "https://localhost/cover", "https://cdn.example.com/movie.mp4"]) {
    expect(() => videoThumbnailUrl(value)).toThrow("thumbnail image");
  }
  const signed = "https://cdn.example.com/cover?token=signed%2Fimage";
  expect(videoThumbnailUrl(signed)).toBe(signed);
});
