# RFD4-Proteina on WebGPU

A browser port of [RFD4-Proteina](https://github.com/RosettaCommons/RFD4-Proteina) (all-atom flow-matching protein
design) that runs entirely on your GPU through WebGPU. There is no server: inputs are prepared, the model runs, and
designs are written out in the page. The editor is [AtomWorks Studio](https://github.com/RosettaCommons/atomworks-studio)
with the Mol* viewer.

**Live:** https://web.rfd4-proteina.org/ (Chrome or Edge with WebGPU; the first design downloads
~330 MB of INT8 weights, cached for later visits; the 138 MB encoder is fetched only for partial
diffusion and inverse folding, so the full set is 469 MB).

## Run locally

```sh
git submodule update --init js   # the model (sokrypton/colabfold-js); a fresh clone: git clone --recurse-submodules
npm run serve          # http://localhost:4173 (no-cache static server)
```

No build step is needed for the app itself: everything here is plain ES modules served as-is. `npm run build:studio`
refreshes the embedded AtomWorks Studio from its pinned release (`studio.json`).

## Layout

| Path | What |
| --- | --- |
| `index.html`, `web/` | The page: Studio markup plus the RFD4-Proteina card (`web/app.js`), the in-browser Studio API (`web/studio-api.js`), examples |
| `js/` | The model, as the submodule [`sokrypton/colabfold-js`](https://github.com/sokrypton/colabfold-js) (also LocalFold's): `js/shared/rfd4p/` input pipeline, features, schedules and output; `js/webgpu/rfd4p/` the WebGPU engine; `js/webgl/rfd4p/` the WebGL2 fallback; `js/cpu/rfd4p/` the float32 reference; and LocalFold's refold (`js/fold/design/`). The engine's own tests, kernel and oracle checks and speed notes are there too |
| `studio.json`, `web/page/` | The AtomWorks Studio release this site embeds, and the two page fragments this repo owns (its head additions and the RFD4-Proteina card). `npm run build:studio` downloads that release and composes `index.html` and `assets/` from it |
| `weights/int8/` | INT8 weight shards served to the browser |
| `tools/` | Dev server, Studio build, module stamps, headless-Chrome checks of the page (`tools/gpu/`) |
| `test/` | Node unit tests |

## Tests

```sh
npm test                                                     # Node unit tests
LOCALFOLD_STOCK_FLAGS=1 node tools/gpu-chrome.mjs tools/gpu/check-webapp.js   # end-to-end in headless stock Chrome
npm run test:gpu                                             # the same end-to-end check, with the developer flags
```

The model's parity checks against the PyTorch oracle run in colabfold-js (`cd js && node tools/gpu-chrome.mjs
tools/gpu/rfd4p/check-rfd4p.js`). Contributor and agent notes: [`AGENTS.md`](AGENTS.md); performance work:
[`js/docs/RFD4P-SPEED.md`](https://github.com/sokrypton/colabfold-js/blob/main/docs/RFD4P-SPEED.md).

## Weights

`weights/int8/` is exported from the [`nvidia/RFD4-Proteina`](https://huggingface.co/nvidia/RFD4-Proteina) checkpoint
with colabfold-js's `tools/export_rfd4p_model.py`; see the model card for its terms.

## License

Code in this repository: MIT. Third-party components (AtomWorks Studio, Mol*, fzstd, py2Dmol): see
[`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md).
