# Document processing and export

Open a document in **Knowledge** to read its stored text or choose **Export**.
**Edit content** lets you revise the text page by page. **Save to knowledge base**
updates the stored document and schedules indexing. RiA checks the version before
saving, and an old citation can point to a superseded version. For a synced
document, edit the original file and sync again. For a scan, wait for text
recognition to finish. While saving is unavailable, **Edit copy** still lets
you export the available text.

**Export copy** downloads the current edits without saving them to the library.
Check the layout in the preview tab and change the filename or syntax under
**Export options**. Returning to the original keeps unsaved edits until you
leave the page. A failed or cancelled export also keeps them.

## Input limits

| Source | Accepted input | Text recognition |
| --- | --- | --- |
| [Knowledge import](document-knowledge.md) | PDF, Word `.docx`, UTF-8 Markdown or TXT, up to 32 MiB per file | RiA can read scanned PDF pages in the background and index the recognised text. |
| Chat attachments | PDF or Word `.docx` for document processing, up to 8 MiB per file. All uploads in one message share the six-file and 24 MiB limits. | Chat extracts existing text. Import a scan into Knowledge first for OCR. |
| Standalone parse API | The same formats and file limit as knowledge import, in a multipart request of at most 33 MiB | Returns extracted text immediately and requires readable text. It does not start a background job. |

The shared local parser allows up to 1,000 PDF pages and 4,000,000 extracted
characters, with a 90-second parse deadline. Legacy `.doc` files are unsupported.
When preparing a model request, RiA includes at most 100,000 characters of
document attachment text in total. It rejects an oversized current message and
can omit earlier attachments to stay within that limit.

The independent document-processor navigation entry and workspace are removed.
Existing `/document-processor` links redirect to the knowledge library; links
with a `document` parameter redirect to that document's detail page.

## Conversion and preview

Choose **Markdown structure** to interpret headings, emphasis, lists, tables, code,
links and footnotes, or **Plain text** to preserve literal Markdown characters.
Word uploads escape literal symbols while retaining extracted heading/list/table
structure; existing knowledge documents use their already extracted text.
Review that representation and change the content type when needed.

Exports are generated on demand as Markdown, TXT, HTML or Word `.docx`.
**Export** downloads the displayed source version, refusing changed/deleted sources.
**Export copy** downloads current edits without changing the knowledge document.
Markdown preserves Markdown source; plain text exported to Markdown escapes
formatting punctuation. TXT renders Markdown
structure as readable text and tab-separated table rows. Word includes A4 page
settings, heading styles, emphasis, real numbered/bulleted lists, code paragraphs
and table headers/cells. HTML includes standalone document styling and UTF-8.
No Microsoft Office installation is required for export.

Use **Export label language** beside **Export** or the chat conversion format
to choose **English** or **简体中文** independently of the interface language.
The preview and download use that choice for generated image and footnote
labels. The source text, Markdown alt text, URLs and footnote contents stay
as written. Changing the label language does not translate the document.

**Default** keeps the existing Chinese labels. When parsing a Word file,
RiA first checks for an explicit English or Chinese document language in its
core properties (`dc:language`). An explicit choice overrides that metadata.
The parser uses the resulting language for generated column names and
merged-cell annotations. Existing knowledge documents retain their stored
text, including annotations added at import. Word conversion does not
extract embedded images, their alt text, review comments or native footnotes.

Conversion uses text structure, not the original visual layout. Images, original
pagination, headers/footers, merged cells and complex formatting are not preserved.
PDF extraction order needs human review. External images remain descriptions and
URLs; RiA does not download them. Raw HTML is escaped as literal text. HTML links
permit HTTP(S)/mailto only, and HTML exports carry a restrictive content policy.
The preview runs in an iframe without script, form or same-origin permissions.
Styles remain confined to that frame.

Exports accept up to 4,000,000 characters and 20,000 syntax nodes, with nesting
limited to 32 levels and tables to 2,000 rows and 64 columns. Preview and
**Export copy** send a JSON body limited to 1 MiB, so a large stored document
may still export directly when the edited copy exceeds the request limit.
Output is capped at 8 MiB. Invalid Unicode or control characters fail before
generating XML or filenames. RiA generates downloads on demand.

## Chat tools

Two built-in tools work with document content.

| Tool | Behavior |
| --- | --- |
| `readDocument` | Read a knowledge document by `documentId`, with `offset` and `limit` (default 6,000, maximum 12,000 UTF-16 characters); returns page excerpts, a content version and `nextOffset` |
| `convertDocument` | Prepare a download of a knowledge document (`documentId`) or a PDF or Word attachment (`attachmentId`) as `md`, `txt`, `html` or `docx`. The optional `targetLocale` controls generated labels. The tool returns a URL and a download button |

The model can find document IDs through `searchKnowledge`. Access to knowledge
documents follows the conversation's topic scope. Both tools follow the
assistant tool allowlist and run budgets. In the composer, type `/` and choose **Read document**
or **Convert and export document**. Attached PDF or Word files are the source when
there are any; otherwise choose a document by filename from the current topics.
Converting with no message text runs at once and needs no model, one result per
file, and a failure keeps the choice for a retry. With text, or for reading, the
message goes to the model. An attachment's extracted text travels with the
message, so reading it needs no separate `readDocument` call. A choice applies
to one message and does not change which tools the model can use afterwards.
They do not read arbitrary filesystem paths, write files to granted folders or
upload content. File saving happens when the user clicks download. Model-assisted
chat remains subject to normal provider usage. Preview and export require no model key.

Downloads in chat survive service restart while that source version exists; an
attachment's copy lasts as long as the attachment does. A changed source returns 409 and requires a fresh conversion; a deleted source
returns 404. Download errors stay in chat instead of saving an error response as
a Word file. Document details provide the same formats directly.

## Local API

All endpoints use the existing local session, Host/Origin checks and restore gate.

| Endpoint | Request / result |
| --- | --- |
| `POST /api/document-processor/parse` | Multipart `file` and optional `targetLocale`, 33 MiB envelope. Returns extracted pages, editable content, syntax, limitations and the selected or detected locale when available |
| `POST /api/document-processor/export` | JSON `{ filename, content, syntax, format, targetLocale? }`, at most 1 MiB. Returns attachment bytes with UTF-8 filename metadata |
| `GET /api/document-processor/source/:id` | Current full extracted knowledge document, without original file bytes |
| `PATCH /api/documents/:id` | Save edited text with the current `contentHash` and a `pages` array of strings in the original page order |
| `GET /api/documents/:id/export?format=docx&version=<hash>` | Download exactly the named source version; unsupported or duplicate parameters fail |
| `GET /api/media/:id/export?format=docx` | Convert an existing PDF or Word attachment by its media ID |

The parse and export requests accept `targetLocale` values `zh-CN` and `en-US`.
For either GET download, append `&targetLocale=en-US` or `&targetLocale=zh-CN`.
Omit the field to keep the default. Unsupported values and duplicate query
parameters fail. When exporting a separate parse response, pass its
`targetLocale` through to the export request to keep the labels consistent.

Parsing shares the document-preview quota of 30 attempts per minute.
Exports and layout previews share 20 attempts per minute. Saving changes uses
the document quota of 60 attempts per minute. There are no automatic conversion retries.

## Verification

Server regressions exercise real PDF/Word extraction and DOCX read-back, Unicode,
literal markup, table cell relationships, invalid/oversized files, cancellation,
authentication, quotas, scoped tools and version changes. Production-renderer
tests cover all four copy downloads, version-bound original downloads, the isolated
preview, compact narrow layouts, legacy redirects, citation navigation, failure
recovery, obsolete responses and chat downloads across restart.
Electron smoke also downloads a Word file through the actual renderer's blob
download, then submits those bytes to the parser to verify retained table values.
Browser provider responses are offline fixtures; they do not prove live-model tool selection quality
or exact visual fidelity in every Word editor. Chromium may report rejected
automation-recorder injection into the intentionally script-free preview frame;
tests separately require no executable content or remote-image requests.

Implementation references: [Markdown syntax tree parser](https://github.com/syntax-tree/mdast-util-from-markdown),
[GFM extensions](https://github.com/syntax-tree/mdast-util-gfm),
[WordprocessingML structure](https://learn.microsoft.com/en-us/office/open-xml/word/structure-of-a-wordprocessingml-document).
