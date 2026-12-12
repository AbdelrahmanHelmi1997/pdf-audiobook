#!/usr/bin/env python3
"""Generate small English test PDFs with no dependencies.

Usage: python3 samples/make_samples.py
Writes into the samples/ folder next to this script.
"""
import os

OUT = os.path.dirname(os.path.abspath(__file__))

PARAGRAPHS = [
    "The quick brown fox jumps over the lazy dog. This sentence is here to test",
    "how text is read from a PDF file. Some words are split with a hyphen at the end of a infor-",
    "mation line, just like in real books. Dr. Smith went to Washington.",
    "He arrived at 5 p.m. and left soon after.",
    "Is this a question? Yes! It is. And here is one more sentence to finish the paragraph.",
]


def escape(s):
    return s.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")


def page_stream(page_no, total):
    lines = [f"BT /F1 10 Tf 72 760 Td (Sample Book Title) Tj ET"]  # header
    y = 700
    lines.append(f"BT /F1 16 Tf 72 {y} Td (Chapter {page_no}) Tj ET")
    y -= 30
    for text in PARAGRAPHS:
        lines.append(f"BT /F1 12 Tf 72 {y} Td ({escape(text)}) Tj ET")
        y -= 18
    lines.append(f"BT /F1 10 Tf 300 40 Td ({page_no}) Tj ET")  # page number footer
    return "\n".join(lines)


def build_pdf(num_pages):
    objects = []  # index 0 -> object 1

    def add(body):
        objects.append(body)
        return len(objects)

    catalog = add("")  # placeholder, filled below
    pages = add("")
    font = add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>")

    page_ids = []
    for n in range(1, num_pages + 1):
        stream = page_stream(n, num_pages)
        content = add(f"<< /Length {len(stream)} >>\nstream\n{stream}\nendstream")
        page = add(
            f"<< /Type /Page /Parent {pages} 0 R /MediaBox [0 0 612 792] "
            f"/Contents {content} 0 R /Resources << /Font << /F1 {font} 0 R >> >> >>"
        )
        page_ids.append(page)

    kids = " ".join(f"{p} 0 R" for p in page_ids)
    objects[catalog - 1] = f"<< /Type /Catalog /Pages {pages} 0 R >>"
    objects[pages - 1] = f"<< /Type /Pages /Kids [{kids}] /Count {num_pages} >>"

    out = bytearray(b"%PDF-1.4\n")
    offsets = []
    for i, body in enumerate(objects, start=1):
        offsets.append(len(out))
        out += f"{i} 0 obj\n{body}\nendobj\n".encode("latin-1")
    xref = len(out)
    out += f"xref\n0 {len(objects) + 1}\n0000000000 65535 f \n".encode()
    for off in offsets:
        out += f"{off:010d} 00000 n \n".encode()
    out += f"trailer\n<< /Size {len(objects) + 1} /Root {catalog} 0 R >>\nstartxref\n{xref}\n%%EOF\n".encode()
    return bytes(out)


def write(name, data):
    with open(os.path.join(OUT, name), "wb") as f:
        f.write(data)
    print("wrote", name)


if __name__ == "__main__":
    write("english-5-pages.pdf", build_pdf(5))
    write("english-300-pages.pdf", build_pdf(300))
    write("broken.pdf", b"%PDF-1.4\nthis file is corrupted and has no real content\n")
    write("not-a-pdf.txt", b"just a text file\n")
