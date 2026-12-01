# MVP roadmap

## 0.1 — Workspace and job intake
- [x] Two-panel browser workspace for source image and task options
- [x] Multi-select task operations, including Add a person
- [x] Provider selection: Magnific/Nano Banana, OpenAI, other
- [x] Protected-elements checklist
- [x] Prompt modes: manual, ChatGPT-assisted placeholder, template
- [x] Multiple reference uploads
- [x] Job Manifest preview
- [x] FastAPI upload and manifest persistence

## 0.2 — Job management read-only
- [x] Job history list with newest-first ordering
- [x] Search by job ID, source filename, and operation
- [x] Job detail view with source preview and metadata
- [x] Reference previews and links
- [x] Original prompt and protected-elements view
- [x] Download Job Manifest JSON
- [x] Read-only execution and publication safety indicators
- [x] Backend list, detail, and safe job-file read endpoints
- [x] Local smoke tests for history, search, detail, preview and manifest download

## 0.3 — Safe draft management
- [x] Edit DRAFT metadata without changing source or reference files
- [x] Duplicate a job with independent copies of source and references
- [x] Reset execution and publication flags on duplicated jobs
- [x] Archive and restore jobs without deleting their files
- [x] Active, archived and all-jobs views
- [x] Revision number and updated timestamp
- [x] Append-only JSONL audit events for create, edit, duplicate, archive and restore
- [x] Backend unit tests for edit, duplicate, archive, restore and safety restrictions
- [ ] Local API and UI smoke tests on the user's Mac

## 0.4 — Reliability and audit
- [ ] Automated frontend tests
- [ ] File signature validation in addition to MIME validation
- [ ] Configurable upload quotas and retention policy
- [ ] Persistent job index and status transitions
- [ ] Task profile compatibility rules
- [ ] UI for viewing and exporting the audit history

## 0.5 — Image pipeline
- [ ] Mask authoring and protected-region overlays
- [ ] Provider adapter interface with explicit dry-run
- [ ] Magnific and OpenAI API integrations
- [ ] Deterministic compositing and QC Engine v1.2 integration
- [ ] Result comparison and human approval

## 0.6 — Production workflow
- [ ] Version history for generated image assets
- [ ] Batch jobs
- [ ] Role-based access
- [ ] Controlled UPDATE gate; never publish automatically after generation


## Experimental visual tools — feature/image-visual-tools
- [x] React 18-compatible Konva canvas mask editor
- [x] Rectangular allow/protect regions and undo/reset
- [x] Native-resolution binary PNG mask export (white=allowed, black=protected)
- [x] Before/after interactive comparison via react-compare-slider
- [x] Local file selection; optionally reuse the image selected in Workspace
- [ ] Local Mac acceptance test
- [ ] Precise polygon/brush mask tools
- [ ] Backend mask storage and job association
- [ ] Automatic QC using ELITECH IMAGE QC ENGINE
- [ ] Human approval for publication

This work is isolated on a feature branch and does not send images to providers or modify stored job originals.

## Mask Editor v0.5 — feature/mask-editor-v0.5
- [x] Native-coordinate rectangular mask editor retained
- [x] Allow brush and protective eraser with adjustable 5–150 px diameter
- [x] Zoom from 100% to 500%, pan with Hand tool
- [x] Threshold exported PNG to strictly binary black/white
- [x] Select existing draft job and load its original via backend
- [x] Save a separate, revisioned PNG mask under the job folder with SHA-256
- [x] Verify mask signature, source dimensions and strict 0/255 pixels server-side
- [x] Keep original and references unchanged; append MASK_SAVED audit event
- [ ] Local Mac UI acceptance; inspect brush strokes and zoom/pan accuracy
- [ ] Automated image/object segmentation and precision contours
- [ ] Link saved mask to provider execution once provider adapters exist

No AI calls, QC approval or automatic publication in this release. Mask saves are only
allowed for active DRAFT jobs before execution. Existing main stays stable until approval.

## Mask Editor v0.6 — exact contours (feature/mask-editor-v0.6)
### Delivery 1 — Polygon Tool
- [x] Add polygon contour with native-resolution vertex coordinates
- [x] Separate allow and protect polygon modes
- [x] Close polygons with 3+ points, undo individual vertices and cancel draft
- [x] Integrate polygons into ordering, binary PNG export, and approximate coverage
- [x] Preserve all v0.5 brush, zoom/pan, job storage and before/after tools
- [ ] Local Mac visual acceptance and binary mask validation on irregular contours

### Delivery 2 — Smart Selection / Refine Edge (not implemented yet)
- [x] Browser-only connected-color region selection with preview and explicit accept/cancel (NOT object segmentation)
- [ ] True object segmentation with explicit user initiation; no automatic model uploads
- [ ] Return proposed polygon/mask as unapproved draft
- [ ] Allow brush refinement before saving
- [ ] Protected logo/text/footer/guarantee zones as explicit hard exclusions
- [ ] QC check for protected-region overlap and mask consistency
- [ ] Compare mask revisions and restore a prior approved mask

### Safety and acceptance
- Never alter the source asset; all changes are separate binary mask assets.
- White = editable; black = protected. Later actions override earlier actions.
- Never call AI or publish to WB without explicit later authorizations.
- Do not merge until automated CI and user Mac acceptance tests pass.

## v0.6.2 — Local Smart Object Selection (experimental)
- [x] Opt-in local GrabCut preview API, in-memory only, with bounded preview resolution
- [x] User draws bounding box, requests proposal and explicitly accepts/rejects
- [x] Return transparent binary-alpha segmentation PNG; preserve uploaded source
- [x] Accepted proposal can be corrected with existing allow/protect strokes and polygons
- [x] No external AI calls, automatic writes, or WB publication
- [ ] Verify on a Mac using real ELITECH product photos; protect all branded elements manually
- [ ] Compare accurate shape and internal holes; inspect full-size binary mask
- [ ] Evaluate higher-quality model-based segmentation; GrabCut has no semantic understanding

Limits: GrabCut is a classical local computer-vision method, not prompt-based AI.
The mask remains a proposal until manually accepted, and saving to a DRAFT job
still requires the existing explicit Save button.
