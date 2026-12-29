# Patches

Patches against the submodules in `third_party/`, applied by `scripts/apply-patches.sh`
(idempotent; run automatically by `scripts/build-engine.sh`).

- `patches/musescore/*.patch` apply to `third_party/musescore`
- `patches/muse_framework/*.patch` apply to `third_party/muse_framework`

Rules: one patch per problem, named `NNNN-short-desc.patch`, each starting with a
header comment saying why it exists. Generate with
`git -C third_party/musescore diff -- <files> > patches/musescore/NNNN-short-desc.patch`.
