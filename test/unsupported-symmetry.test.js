import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { buildBatch, parseCifToAtomArray } from '../js/shared/rfd4p/pipeline/index.js';
import { StudioDoc } from '../web/studio-api.js';

const input = readFileSync(new URL('../web/studio/examples/unconditional.cif', import.meta.url), 'utf8');
const unsupported = /Symmetry-constrained design is not supported/;

test('CIF symmetry settings are rejected before the editor or model can discard them', () => {
  for (const field of [
    '_annotation_sym-id_0_system.val0 C3',
    '_annotation_SYM-ID_0_system.val0 C3',
    'loop_\n_annotation_sym-frames_0_system.val0\n1',
    'loop_\n_atom_site.sym_transform_id\n0',
  ]) {
    const cif = `${input}\n${field}\n`;
    assert.throws(() => new StudioDoc(cif, 'symmetry'), unsupported);
    assert.throws(() => buildBatch(cif), unsupported);
  }
});

test('symmetry specs are rejected in object, JSON, YAML and multi-example inputs', () => {
  const spec = { contig: '5', symmetry: { id: 'C3' } };
  for (const input of [spec, JSON.stringify(spec), 'contig: 5\nsymmetry:\n  id: C3',
    { global_args: { symmetry: { id: 'C3' } }, example: { contig: '5' } }]) {
    assert.throws(() => buildBatch(input), unsupported);
  }
  assert.equal(buildBatch({ contig: '5', symmetry: null }).n, 5);
});

test('pre-parsed symmetry annotations cannot be cleared by condition-spec loading', () => {
  const atoms = parseCifToAtomArray(input);
  atoms.annotations.sym_transform_id = [0];
  assert.throws(() => buildBatch(atoms), unsupported);
  assert.throws(() => buildBatch({ contig: '5' }, { inputAtomArray: atoms }), unsupported);
  assert.throws(() => buildBatch({ input: [atoms] }), unsupported);
});

test('ordinary crystallographic symmetry does not imply a symmetric design', () => {
  const cif = `${input}\n_symmetry.space_group_name_H-M 'P 1'\n`;
  assert.equal(buildBatch(cif).n, 250);
  assert.equal(new StudioDoc(cif, 'ordinary').atoms.nAtoms, 1);
});
