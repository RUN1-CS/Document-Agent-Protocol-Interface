// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 RUN1-CS

/**
 * Tiny dependency-free PDF writer (Helvetica, Latin-1 text only). Used by the demo seeder and tests
 * so a MariaDB demo can be populated without shipping binary fixtures.
 */
export function makePdf(pages: string[][]): Buffer {
  const escapePdfText = (text: string) =>
    text
      .replace(/[^\x20-\x7e\xa0-\xff]/g, "?")
      .replace(/\\/g, "\\\\")
      .replace(/\(/g, "\\(")
      .replace(/\)/g, "\\)");

  const objects: string[] = [];
  const addObject = (objectBody: string): number => objects.push(objectBody); // returns 1-based object number

  addObject("<< /Type /Catalog /Pages 2 0 R >>"); // 1
  addObject(""); // 2 (filled below)
  addObject(
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
  ); // 3

  const pageObjectNumbers: number[] = [];
  for (const lines of pages) {
    const stream = `BT /F1 11 Tf 14 TL 50 790 Td ${lines.map((line) => `(${escapePdfText(line)}) Tj T*`).join(" ")} ET`;
    const contentObjectNumber = addObject(
      `<< /Length ${Buffer.byteLength(stream, "latin1")} >>\nstream\n${stream}\nendstream`,
    );
    const pageObjectNumber = addObject(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentObjectNumber} 0 R >>`,
    );
    pageObjectNumbers.push(pageObjectNumber);
  }
  objects[1] =
    `<< /Type /Pages /Count ${pageObjectNumbers.length} /Kids [` +
    `${pageObjectNumbers.map((objectNumber) => `${objectNumber} 0 R`).join(" ")}] >>`;

  let pdfContent = "%PDF-1.4\n";
  const objectOffsets: number[] = [];
  objects.forEach((objectBody, index) => {
    objectOffsets.push(Buffer.byteLength(pdfContent, "latin1"));
    pdfContent += `${index + 1} 0 obj\n${objectBody}\nendobj\n`;
  });
  const crossReferenceOffset = Buffer.byteLength(pdfContent, "latin1");
  pdfContent += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const objectOffset of objectOffsets) {
    pdfContent += `${String(objectOffset).padStart(10, "0")} 00000 n \n`;
  }
  pdfContent += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${crossReferenceOffset}\n%%EOF\n`;
  return Buffer.from(pdfContent, "latin1");
}
