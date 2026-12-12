# DocuMind AI — Demo walkthrough (about 12 minutes)

All documents in this demo are synthetic. Generate them once with `pnpm eval:generate` (they are written to
`eval/dataset/`).

## Before the demo

```bash
docker compose up -d postgres redis
pnpm db:migrate && pnpm db:seed          # once
pnpm dev:document-engine                 # terminal 1 (first OCR call loads models, ~10 s)
pnpm dev:worker                          # terminal 2
pnpm dev:web                             # terminal 3 → http://localhost:3000
```

Check `http://localhost:3000/api/health` shows `database: ok` and `redis: ok`. Sign in as the reviewer
account from `.env`. Close other tabs that could show real documents.

## 1. The problem (1 min)

"Finance teams receive invoices as PDFs, scans, photos and spreadsheets. They need the numbers out, checked,
and reconciled against their ledger — and they need to trust every number. DocuMind reads the documents with
a free-tier AI model, but every number is checked by deterministic rules, and every value links back to the
page it came from."

## 2. Upload everything at once (1 min)

**Upload** page → drag in, from `eval/dataset/`:

- `digital-01.pdf`, `digital-planted-total-mismatch.pdf`, `digital-planted-ambiguous-date.pdf`,
  `digital-planted-bare-dollar.pdf`
- `scanned-03.pdf` (skewed, noisy scan), `image-03.jpg` (photo-like JPEG)
- `multi-invoice-scanned.pdf` (three invoices, one spanning two pages)
- `duplicate-of-digital-01.pdf` (a re-scanned copy of `digital-01.pdf`)
- `ap-ledger.xlsx` (the accounts-payable ledger)

Point out: the upload returns immediately; files are type-checked by their content, not their name. Try
renaming a `.txt` file to `.pdf` — it is rejected.

## 3. Live processing (2 min)

**Jobs** page, then a document's detail page:

- the 10 stages tick through; scans spend time in `OCR_PROCESSING`, everything waits its turn for Gemini
  (one request every 4 seconds, to stay inside the free tier)
- the spreadsheet skips OCR and AI: ledger rows are mapped deterministically
- **Settings** shows the model and that the free-tier guard is on; no paid provider exists in the code

If the free-tier daily quota runs out, the document shows `rate_limited` instead of failing; **Reprocess →
Resume** continues later without re-sending finished pages.

## 4. Extraction with evidence (2 min)

Open `scanned-03.pdf` → its invoice.

- the page preview with OCR text on one side, extracted fields on the other
- each field shows the quote it came from and a confidence
- the OCR confidence per page

Open `multi-invoice-scanned.pdf`: three invoices found; the third combines pages 3 and 4.

## 5. The model does not guess (2 min)

- `digital-planted-ambiguous-date.pdf` prints `03/04/2026`. The date is **empty**, marked uncertain,
  `MISSING_DATE` — March 4 or April 3 cannot be decided from the document.
- `digital-planted-bare-dollar.pdf` prints `$…`. Currency is **empty** — US, Canadian or Australian dollars?
- Contrast: `€`, `£`, `US$`, `EUR` are read as currencies.

## 6. Deterministic validation catches errors (2 min)

**Validation** page:

- `digital-planted-total-mismatch.pdf`: the printed total is 100.00 more than subtotal + tax.
  `TOTAL_MISMATCH` shows expected vs actual, computed with exact decimals.
- `duplicate-of-digital-01.pdf`: `DUPLICATE_INVOICE` (same supplier, number, date, currency and total as an
  earlier upload). The original is not flagged.
- Open one, correct a field (e.g. type the right total), give a reason, save. The rule re-runs immediately; the
  correction appears in the history with who/when/old/new. Try approving an invoice that still has errors
  without a reason → refused.

## 7. Reconciliation against the ledger (1 min)

**Compare** page → the automatic comparisons are already there (documents sharing invoice numbers are
compared by the pipeline). Open the ledger comparisons:

- matching invoices: `match`
- one ledger row has a total that differs from the PDF: `mismatch` on `total`, with both values, the
  difference, the PDF page and the spreadsheet cell.

## 8. Search (1 min)

**Search** page:

- `Fabrikam` → keyword hits with highlighted passages and page numbers
- `invoices above 5000 GBP` → shows how the sentence was interpreted (filters), then results
- a vague phrase such as `software licences and support contracts` → semantic matches from the local
  embedding model

## 9. Honest numbers (30 s)

Show `docs/EVALUATION_REPORT.md`: measured accuracy, error rates and throughput on labeled synthetic data,
including what did not work.

## Questions to expect

- *Why not let the model check the totals?* — It can be confidently wrong; decimal rules cannot.
- *What happens at 1,000 pages?* — Pages are processed in batches with checkpoints: 1,000 pages parse in
  about 23 s; AI extraction is bounded by the free tier (about 20 minutes). See the evaluation report.
- *What about real documents?* — Only with a paid, contracted model tier; free-tier content may be used by
  the provider. The free-tier guard would be replaced by an explicit configuration, not removed silently.
