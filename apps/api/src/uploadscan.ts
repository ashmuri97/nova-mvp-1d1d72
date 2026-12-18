/**
 * Quality & Security, Phase 8 tranche 2: upload malware scanning — an
 * honest, zero-dependency BOUNDARY check on the single upload surface.
 *
 * The upload route (POST /api/projects/:id/files) receives a base64 blob,
 * decodes it, and keeps ONLY extracted text plus metadata — the raw bytes
 * are never stored, never executed and never served back. This module is
 * the check on those bytes at the boundary, BEFORE any extraction,
 * insertion or workflow dispatch:
 *
 * 1. The EICAR standard antivirus-test signature (the industry test
 *    file), matched anywhere in the buffer. This is the canonical proof
 *    that a scanner is actually wired in, not a claim.
 * 2. Native executable formats — PE ("MZ"), ELF, Mach-O (all endianness
 *    variants) and Mach-O fat binaries — by magic bytes at offset 0. A
 *    file claiming a textual MIME type but carrying an executable header
 *    is a disguise or an honest mistake, and this platform has no use
 *    for native executables anyway: it stores extracted text only.
 *
 * Honest scope (stated, not hidden): this is NOT an antivirus engine —
 * no heuristic analysis, no archive unpacking (a zip/DOCX is NOT
 * refused: those are legitimate containers), no sandbox detonation, no
 * database of wild malware. It catches the canonical test signature and
 * obvious native-executable payloads; everything else passes the
 * boundary. Magic bytes are checked at offset 0 only (an executable
 * hidden mid-file passes — the bytes are dropped after text extraction
 * either way, and the extracted TEXT of a binary payload is inert).
 * The residual exposure is the extracted text itself and its downstream
 * model consumption — both unchanged by this module. Rejections are
 * audited (file.upload_rejected) and answer a named 422, never a silent
 * drop and never a stored row.
 */

const EICAR = 'X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*';

/** Native executable magic bytes, checked at offset 0 only. */
const EXECUTABLE_MAGICS: Array<{ name: string; bytes: Buffer }> = [
  { name: 'a Windows PE (MZ)', bytes: Buffer.from([0x4d, 0x5a]) },
  { name: 'an ELF', bytes: Buffer.from([0x7f, 0x45, 0x4c, 0x46]) },
  { name: 'a Mach-O', bytes: Buffer.from([0xfe, 0xed, 0xfa, 0xce]) },
  { name: 'a Mach-O 64', bytes: Buffer.from([0xfe, 0xed, 0xfa, 0xcf]) },
  { name: 'a Mach-O (little-endian)', bytes: Buffer.from([0xce, 0xfa, 0xed, 0xfe]) },
  { name: 'a Mach-O 64 (little-endian)', bytes: Buffer.from([0xcf, 0xfa, 0xed, 0xfe]) },
  { name: 'a Mach-O fat binary', bytes: Buffer.from([0xca, 0xfe, 0xba, 0xbe]) },
];

/**
 * Scan one uploaded buffer. Returns a human-readable rejection reason, or
 * null when the upload passes the boundary. Pure function: no I/O, no
 * state, safe on untrusted input (the EICAR substring search is bounded
 * by the already-enforced 8 MB cap).
 */
export function scanUpload(buf: Buffer): string | null {
  if (buf.length === 0) return null;
  if (buf.includes(EICAR, 0, 'latin1')) {
    return 'upload rejected: the EICAR antivirus-test signature was detected in this file';
  }
  for (const magic of EXECUTABLE_MAGICS) {
    if (buf.length >= magic.bytes.length && buf.subarray(0, magic.bytes.length).equals(magic.bytes)) {
      return `upload rejected: this file starts with ${magic.name} executable header — this platform keeps extracted text only, never executables`;
    }
  }
  return null;
}
