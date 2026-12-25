import os from 'node:os';
import path from 'node:path';

/**
 * Default model locations for the sherpa-onnx speaker engine (pyannote segmentation + 3D-Speaker embedding).
 * Models are not shipped with the app; see models/README.txt for download commands.
 */
export const DEFAULT_SHERPA_SEGMENTATION_MODEL =
  process.env.PERFI_SHERPA_SEG_MODEL ||
  path.join(
    os.homedir(),
    'perfi-models',
    'sherpa-models',
    'sherpa-onnx-pyannote-segmentation-3-0',
    'model.onnx',
  );

export const DEFAULT_SHERPA_EMBEDDING_MODEL =
  process.env.PERFI_SHERPA_EMB_MODEL ||
  path.join(
    os.homedir(),
    'perfi-models',
    'sherpa-models',
    '3dspeaker_speech_campplus_sv_zh-cn_16k-common.onnx',
  );
