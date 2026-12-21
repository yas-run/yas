/** Decode in the browser's default canvas color space. */
export async function imageCanvas(source: Blob): Promise<HTMLCanvasElement> {
  const bitmap = await createImageBitmap(source);
  try {
    if (bitmap.width < 1 || bitmap.height < 1)
      throw new Error("decoded image has no pixels");
    const canvas = document.createElement("canvas");
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("2D canvas is unavailable");
    context.drawImage(bitmap, 0, 0);
    return canvas;
  } finally {
    bitmap.close();
  }
}

/** Convert a browser-decodable image for PNG-only clipboard and drop targets. */
export async function imageToPng(source: Blob): Promise<Blob> {
  const canvas = await imageCanvas(source);
  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(
      (blob) =>
        blob ? resolve(blob) : reject(new Error("canvas returned no PNG data")),
      "image/png",
    );
  });
}
