/**
 * PDF text extraction for `read_attachment`, with unpdf (pdf.js), as in
 * jivedrive's search extraction.
 */
import { extractText, getDocumentProxy } from "unpdf";

/**
 * Extract a PDF's text, all pages merged.
 *
 * @param bytes - the PDF file
 * @returns the text (NUL characters removed), or null when the PDF
 *   cannot be parsed (corrupt or password-protected)
 */
export async function extractPdfText(
  bytes: Uint8Array,
): Promise<string | null> {
  try {
    const pdf = await getDocumentProxy(new Uint8Array(bytes), {
      verbosity: 0,
    });
    // unpdf's proxy has no destroy of its own; tear down via its loading
    // task so pdf.js releases the parsed document now, not at some GC.
    const task = pdf.loadingTask;
    try {
      const { text } = await extractText(pdf, { mergePages: true });
      return text.replace(/\0/g, "");
    } finally {
      void task.destroy();
    }
  } catch {
    return null;
  }
}
