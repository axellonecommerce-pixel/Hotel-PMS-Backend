/** Extracts selectable text. Image-only/scanned statements intentionally require a bank CSV/OFX export. */
export async function extractPdfText(data: Uint8Array) {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const document = await pdfjs.getDocument({ data }).promise;
  const lines: string[] = [];
  for (let pageNumber = 1; pageNumber <= document.numPages; pageNumber += 1) {
    const page = await document.getPage(pageNumber);
    const content = await page.getTextContent();
    let currentY: number | null = null;
    let line: string[] = [];
    for (const item of content.items) {
      if (!("str" in item) || !item.str.trim()) continue;
      const y = item.transform[5] ?? 0;
      if (currentY !== null && Math.abs(y - currentY) > 2) { lines.push(line.join(" ")); line = []; }
      currentY = y;
      line.push(item.str.trim());
    }
    if (line.length) lines.push(line.join(" "));
  }
  return lines.join("\n");
}
