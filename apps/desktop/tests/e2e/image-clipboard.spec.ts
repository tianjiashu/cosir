import { expect, test } from "@playwright/test";

/** Real browser decode/encode and clipboard; only the image inputs are synthetic. */
test("image copying preserves pixels and releases decode resources, including failures", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.route("**/image-clipboard-test", route => route.fulfill({ contentType: "text/html", body: "<!doctype html><title>Image copy</title>" }));
  await page.goto("/image-clipboard-test");
  const results = await page.evaluate(async () => {
    const modulePath = "/lib/clipboard.ts";
    const { copyText } = await import(modulePath);
    const create = URL.createObjectURL.bind(URL);
    const revoke = URL.revokeObjectURL.bind(URL);
    const urls = new Set<string>();
    let created = 0;
    URL.createObjectURL = blob => { const url = create(blob); urls.add(url); created++; return url; };
    URL.revokeObjectURL = url => { urls.delete(url); revoke(url); };
    try {
      const options = { success: "Copied", logEvent: "test_image_copy_failed" };
      const canvas = document.createElement("canvas");
      canvas.width = 13;
      canvas.height = 7;
      canvas.getContext("2d")!.fillStyle = "red";
      canvas.getContext("2d")!.fillRect(0, 0, 13, 7);
      const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="13" height="7"><rect width="13" height="7" fill="red"/></svg>';
      const inputs = [
        ["png", canvas.toDataURL("image/png")],
        ["jpeg", canvas.toDataURL("image/jpeg")],
        ["webp", canvas.toDataURL("image/webp")],
        ["svg", `data:image/svg+xml,${encodeURIComponent(svg)}`],
        ["svg-viewbox", `data:image/svg+xml,${encodeURIComponent(svg.replace('width="13" height="7"', 'viewBox="0 0 13 7"'))}`],
        ["gif", "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7"],
      ];
      const copied = [];
      for (const [format, image] of inputs) {
        const before = created;
        const success = await copyText({ image }, options);
        const [entry] = await navigator.clipboard.read();
        const blob = await entry.getType("image/png");
        const bitmap = await createImageBitmap(blob);
        const pixels = document.createElement("canvas");
        pixels.width = bitmap.width;
        pixels.height = bitmap.height;
        pixels.getContext("2d")!.drawImage(bitmap, 0, 0);
        copied.push({ format, success, width: bitmap.width, height: bitmap.height, pixel: [...pixels.getContext("2d")!.getImageData(0, 0, 1, 1).data], conversions: created - before });
        bitmap.close();
      }
      const invalid = await copyText({ image: "data:image/svg+xml,broken" }, options);
      // Exercise a later failure too: URL lifetime spans PNG encoding and still ends if it fails.
      const toBlob = HTMLCanvasElement.prototype.toBlob;
      HTMLCanvasElement.prototype.toBlob = callback => callback(null);
      let encodeFailure;
      try { encodeFailure = await copyText({ image: inputs[3][1] }, options); }
      finally { HTMLCanvasElement.prototype.toBlob = toBlob; }
      return { copied, invalid, encodeFailure, outstanding: urls.size };
    } finally {
      URL.createObjectURL = create;
      URL.revokeObjectURL = revoke;
    }
  });
  for (const result of results.copied) {
    expect(result.success, result.format).toBe(true);
    expect(result.width).toBeGreaterThan(0);
    expect(result.height).toBeGreaterThan(0);
    if (!["gif", "svg-viewbox"].includes(result.format)) {
      expect([result.width, result.height]).toEqual([13, 7]);
      expect(result.pixel[0]).toBeGreaterThan(240);
      expect(result.pixel[1]).toBeLessThan(15);
      expect(result.pixel[3]).toBe(255);
    }
    expect(result.conversions).toBe(result.format === "png" ? 0 : 1);
  }
  expect(results.invalid).toBe(false);
  expect(results.encodeFailure).toBe(false);
  expect(results.outstanding).toBe(0);
});
