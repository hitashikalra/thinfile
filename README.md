# Thinfile

Any file to Markdown, with fewer tokens. Nothing gets uploaded.

**Try it: [hitashikalra.github.io/thinfile](https://hitashikalra.github.io/thinfile/)**

![Thinfile with the Markdown on the left and the finished page on the right](docs/screenshot.png)

Drop in a PDF, Word doc, spreadsheet or slide deck. You get clean Markdown to paste into ChatGPT, Claude or anything else, and you can see how many tokens you saved. All the converting happens in your browser tab.

## Why

Claude reads every PDF page twice: once as text, once as an image. The image alone costs up to 1,568 tokens a page ([docs](https://platform.claude.com/docs/en/build-with-claude/pdf-support)). Markdown keeps the text and drops the image.

A 2-page test PDF went from 4,393 tokens to 1,349.

## What it reads

| Format | What you get |
|---|---|
| PDF | Headings, lists, tables, two-column pages. English scans use OCR |
| DOCX, ODT | Headings, lists, tables. DOCX also keeps links |
| XLSX, XLS, ODS, CSV | One table per visible sheet |
| PPTX | One section per slide, with speaker notes |
| HTML, EPUB | The main text without menus or scripts |
| PNG, JPG, WebP | Printed English text, using OCR |
| RTF, IPYNB, JSON, code, plain text | Text or fenced code blocks |

## What it doesn't do

- Pictures, charts and spreadsheet formulas are left out.
- Old `.doc` and `.ppt` files don't open. Save them as `.docx` or `.pptx` first.
- PDFs with complicated tables can come out wrong. Check anything important.
- OCR makes mistakes, mostly in names and numbers.

## About the token numbers

- Counts use OpenAI's `o200k` tokenizer. Other models differ a little.
- PDFs are compared with the text plus one image per page, using Claude's published image rule.
- Office files are compared with the raw XML inside them. Many chat apps already strip that out, so the real saving there can be smaller.
- Small CSVs can get bigger as Markdown tables. The "Compact tables" setting helps.

## Run it

There's no build step. From this folder:

```sh
python3 -m http.server 8000
```

Then open http://localhost:8000. Opening `index.html` directly mostly works, but reading scans needs the server.

You need to be online, because the libraries load from a CDN.

## Files

- `index.html`: the page and its interface
- `convert.js`: the converter, with no interface code. Use it as `const { md, count, base } = await Convert.file(file)`
- `eng-ocr.txt`: English data for reading scans

## Built with

[PDF.js](https://github.com/mozilla/pdf.js), [Mammoth](https://github.com/mwilliamson/mammoth.js), [Turndown](https://github.com/mixmark-io/turndown), [SheetJS](https://sheetjs.com), [JSZip](https://github.com/Stuk/jszip), [Tesseract.js](https://github.com/naptha/tesseract.js), [gpt-tokenizer](https://github.com/niieani/gpt-tokenizer), [marked](https://github.com/markedjs/marked) and [DOMPurify](https://github.com/cure53/DOMPurify).

## License

MIT. `eng-ocr.txt` is Tesseract's English data, under Apache 2.0.
