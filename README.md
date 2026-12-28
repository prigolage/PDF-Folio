# Folio PDF Editor

A PDF editor that runs entirely in the browser. Open a PDF, review it, edit it, and download a new copy, or close it to discard the changes. Files are processed on your own computer and are never uploaded anywhere.

## What it does

- **View** – read and review; select and copy text. Light and dark themes (toggle in the top bar).
- **Edit** – click text to type in it (the document's own fonts are reused where possible), move or resize paragraphs, images, lines and whole tables (grid, shading and text together), select several items with a drag box, change line colors and widths.
- **Add** text boxes and images.
- **Watermark** – stamp text (CONFIDENTIAL, DRAFT, your own) across all or some pages: once in the centre or repeated, any angle, colour and opacity, over or behind the content.
- **Protect** – lock the downloaded copy with 256-bit AES encryption (PDF security revision 6, which Adobe Acrobat and Reader X and later support): a password to open it, and/or a permissions password that blocks editing, with printing, copying and comments allowed or not.
- **Compress** – make the downloaded file smaller. Pictures stored at more detail than they are shown are scaled down (Balanced: 150 ppi, Smallest: 100 ppi, or your own resolution and photo quality); photos are saved as JPEG while charts and screenshots stay lossless. Every level also repacks the file: uncompressed data is compressed, repeated pictures and fonts (common after combining PDFs) are stored once, and page thumbnails are dropped. "Same quality" does only the repacking. Text, fonts, links, bookmarks and forms are not changed.
- **Fill & sign** – type, draw or photograph your signature and initials (a photo's paper background is removed), then click to place them; add the date, your name, text, ✓ ✕ ● marks. Signatures can be remembered in the browser (never uploaded) and are drawn into the page on download. These are visible signatures like Acrobat's Fill & Sign, not certificate-based digital signatures. Typed signatures use the bundled TeX Gyre Chorus (GUST Font License) plus Great Vibes, Dancing Script and Caveat from Google Fonts when online.
- **Organize** pages – reorder, rotate, delete, duplicate, insert blank pages or other PDFs, extract and split. Combining files keeps the result lean: fonts, logos and other parts the pages share are stored once (and once across files when they are identical), links inside each file keep working, links to removed pages are dropped, and fillable fields from every file stay fillable.
- **Compare** – side-by-side review against the original or another revision, with differences highlighted.
- **Split view** – drag down from the top of the page area to look at two places in the document at once.
- **Export to Word** – editable .docx with real paragraphs, headings, lists and tables.
- Opens password-protected and restricted PDFs (with the password). Korean and other non-Latin text is supported.

## Where your files go

Nowhere. When you open a PDF, the browser reads it into the memory of that tab and Folio works on it there.

- Files are never uploaded, not even to the site hosting the page.
- Nothing is saved in the browser. Closing the PDF, reloading or closing the tab clears it. Only the theme and sidebar choices are remembered.
- Download and Export to Word create new files in your downloads folder; the original is never changed.
- `index.html` sets a Content Security Policy with `connect-src 'self'`, so the page cannot open a connection to any other site. Scripts may only load from the two library CDNs below.

## Hosting with GitHub Pages

1. In the repository on GitHub, go to **Settings → Pages**.
2. Under **Build and deployment**, set **Source** to *Deploy from a branch*, choose the **main** branch and the **/ (root)** folder, then **Save**.
3. After a minute the site is live at `https://<your-user>.github.io/<repository-name>/`.

The page needs internet access to load two libraries from public CDNs (pdf-lib from cdnjs and pdf.js from jsDelivr) and the Instrument Sans interface font from Google Fonts (a bundled copy is used if Google Fonts is blocked). PDFs themselves never leave the browser.

## Making changes

The page is built from the files in `src/`:

| File | What it holds |
| --- | --- |
| `src/app_body.html` | Interface markup and app logic |
| `src/style.css` | Styles |
| `src/engine.js` | PDF reading and rewriting (text, images, lines, tables, pages) |
| `src/docx.js` | PDF to Word conversion |
| `src/crypto.js` | Opening password-protected PDFs and encrypting downloads |
| `src/compress.js` | Reducing the file size: picture downsampling and file repacking |
| `src/unifont.js` | Embedding fonts for Korean and other scripts |

After editing, rebuild `index.html` and commit both:

```sh
sh build.sh
```

`build.sh` needs Python 3 and nothing else. `fonts/` holds the font subsets used when typed characters aren't in a PDF's own fonts; `tools/mkfont.py` regenerates them.

## Licenses

- Fonts in `fonts/`: Instrument Sans (interface) and Noto Sans CJK, both under the SIL Open Font License 1.1, and DejaVu Sans (Bitstream Vera license, DejaVu changes public domain). See `fonts/LICENSE-*.txt`.
- [pdf-lib](https://github.com/Hopding/pdf-lib) (MIT) and [pdf.js](https://github.com/mozilla/pdf.js) (Apache 2.0) are loaded from CDNs at run time.
