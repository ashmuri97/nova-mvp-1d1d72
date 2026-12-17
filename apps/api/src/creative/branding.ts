import { DataStore } from '../store/types.js';
import { HttpError } from '../router.js';
import { Language } from '../language.js';

/**
 * Branding kit per project (Phase 4, Creative Studio — tranche 2).
 *
 * One kit per project: a named palette, a font list, a tone-of-voice note
 * and typed asset references (logo / image / icon, optionally bound to an
 * uploaded project file). The kit's only job downstream is to *feed design
 * prompts*: when a project with a kit generates an image, buildBrandPrompt()
 * appends a compact style block to the prompt (see the images route).
 *
 * Honest scope: colors/fonts/assets are stored as JSON inside TEXT columns
 * (both drivers carry them; a future tranche may normalize assets). The
 * prompt block is plain text guidance — image providers vary in how well
 * they follow it, and nothing here claims brand enforcement.
 */

export interface BrandColor {
  name: string;
  /** #RRGGBB */
  hex: string;
}

export interface BrandAsset {
  name: string;
  kind: 'logo' | 'image' | 'icon';
  /** Optional reference to a file uploaded into the same project. */
  fileId?: number;
}

export interface BrandingKit {
  projectId: number;
  name: string;
  colors: BrandColor[];
  fonts: string[];
  tone: string;
  assets: BrandAsset[];
  updatedAt?: string;
}

const HEX_RE = /^#[0-9a-fA-F]{6}$/;

const LIMITS = {
  name: 100,
  colors: 12,
  colorName: 40,
  fonts: 8,
  fontName: 60,
  tone: 500,
  assets: 20,
  assetName: 80,
};

function parseJsonArray(raw: string): unknown[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function rowToKit(row: { project_id: number; name: string; colors: string; fonts: string; tone: string; assets: string; updated_at: string }): BrandingKit {
  const colors: BrandColor[] = [];
  for (const c of parseJsonArray(row.colors)) {
    if (c && typeof c === 'object' && typeof (c as BrandColor).name === 'string' && typeof (c as BrandColor).hex === 'string') {
      colors.push({ name: (c as BrandColor).name, hex: (c as BrandColor).hex });
    }
  }
  const fonts = parseJsonArray(row.fonts).filter((f): f is string => typeof f === 'string');
  const assets: BrandAsset[] = [];
  for (const a of parseJsonArray(row.assets)) {
    if (a && typeof a === 'object' && typeof (a as BrandAsset).name === 'string' &&
      ((a as BrandAsset).kind === 'logo' || (a as BrandAsset).kind === 'image' || (a as BrandAsset).kind === 'icon')) {
      const asset: BrandAsset = { name: (a as BrandAsset).name, kind: (a as BrandAsset).kind };
      if (typeof (a as { fileId?: unknown }).fileId === 'number') asset.fileId = (a as BrandAsset).fileId;
      assets.push(asset);
    }
  }
  return {
    projectId: row.project_id,
    name: row.name ?? '',
    colors,
    fonts,
    tone: row.tone ?? '',
    assets,
    updatedAt: row.updated_at,
  };
}

/** The kit of a project, or an honest empty default when none is saved yet. */
export async function getBrandingKit(db: DataStore, projectId: number): Promise<BrandingKit> {
  const row = await db.get<{ project_id: number; name: string; colors: string; fonts: string; tone: string; assets: string; updated_at: string }>(
    'SELECT * FROM branding_kits WHERE project_id = ?',
    [projectId]
  );
  if (!row) {
    return { projectId, name: '', colors: [], fonts: [], tone: '', assets: [] };
  }
  return rowToKit(row);
}

function asString(v: unknown): string | null {
  return typeof v === 'string' ? v : null;
}

/** Validate a kit input and normalize it into the stored JSON columns. */
function validateKitInput(input: {
  name?: unknown;
  colors?: unknown;
  fonts?: unknown;
  tone?: unknown;
  assets?: unknown;
}): { name: string; colors: BrandColor[]; fonts: string[]; tone: string; assets: BrandAsset[] } {
  const name = (asString(input.name) ?? '').trim().slice(0, LIMITS.name);

  if (input.colors !== undefined && !Array.isArray(input.colors)) {
    throw new HttpError(400, 'colors must be an array of {name, hex}');
  }
  const colors: BrandColor[] = [];
  for (const c of (input.colors ?? []) as unknown[]) {
    if (!c || typeof c !== 'object') throw new HttpError(400, 'each color must be an object {name, hex}');
    const obj = c as { name?: unknown; hex?: unknown };
    const cname = (asString(obj.name) ?? '').trim().slice(0, LIMITS.colorName);
    const hex = (asString(obj.hex) ?? '').trim();
    if (!HEX_RE.test(hex)) throw new HttpError(400, `invalid color hex "${hex}" (expected #RRGGBB)`);
    colors.push({ name: cname, hex: hex.toUpperCase() });
  }
  if (colors.length > LIMITS.colors) throw new HttpError(400, `at most ${LIMITS.colors} colors are allowed`);

  if (input.fonts !== undefined && !Array.isArray(input.fonts)) {
    throw new HttpError(400, 'fonts must be an array of strings');
  }
  const fonts: string[] = [];
  for (const f of (input.fonts ?? []) as unknown[]) {
    const fname = (asString(f) ?? '').trim().slice(0, LIMITS.fontName);
    if (!fname) throw new HttpError(400, 'font names must be non-empty strings');
    fonts.push(fname);
  }
  if (fonts.length > LIMITS.fonts) throw new HttpError(400, `at most ${LIMITS.fonts} fonts are allowed`);

  const tone = (asString(input.tone) ?? '').trim().slice(0, LIMITS.tone);

  if (input.assets !== undefined && !Array.isArray(input.assets)) {
    throw new HttpError(400, 'assets must be an array of {name, kind, fileId?}');
  }
  const assets: BrandAsset[] = [];
  for (const a of (input.assets ?? []) as unknown[]) {
    if (!a || typeof a !== 'object') throw new HttpError(400, 'each asset must be an object {name, kind, fileId?}');
    const obj = a as { name?: unknown; kind?: unknown; fileId?: unknown };
    const aname = (asString(obj.name) ?? '').trim().slice(0, LIMITS.assetName);
    if (!aname) throw new HttpError(400, 'asset names must be non-empty strings');
    const kind: 'logo' | 'image' | 'icon' | null =
      obj.kind === 'logo' || obj.kind === 'image' || obj.kind === 'icon' ? obj.kind : null;
    if (!kind) throw new HttpError(400, 'asset kind must be one of logo, image, icon');
    const asset: BrandAsset = { name: aname, kind };
    if (obj.fileId !== undefined && obj.fileId !== null) {
      if (typeof obj.fileId !== 'number' || !Number.isInteger(obj.fileId)) {
        throw new HttpError(400, 'asset fileId must be an integer');
      }
      asset.fileId = obj.fileId;
    }
    assets.push(asset);
  }
  if (assets.length > LIMITS.assets) throw new HttpError(400, `at most ${LIMITS.assets} assets are allowed`);

  return { name, colors, fonts, tone, assets };
}

/** Create or replace the project's branding kit (validated, audited). */
export async function saveBrandingKit(
  db: DataStore,
  userId: number,
  projectId: number,
  input: { name?: unknown; colors?: unknown; fonts?: unknown; tone?: unknown; assets?: unknown }
): Promise<BrandingKit> {
  const kit = validateKitInput(input);
  for (const asset of kit.assets) {
    if (asset.fileId === undefined) continue;
    const file = await db.get<{ id: number }>('SELECT id FROM files WHERE id = ? AND project_id = ?', [asset.fileId, projectId]);
    if (!file) throw new HttpError(400, `asset file ${asset.fileId} does not belong to this project`);
  }
  await db.insert(
    `INSERT INTO branding_kits (project_id, name, colors, fonts, tone, assets, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(project_id) DO UPDATE SET
       name = excluded.name, colors = excluded.colors, fonts = excluded.fonts,
       tone = excluded.tone, assets = excluded.assets, updated_at = excluded.updated_at`,
    [
      projectId, kit.name,
      JSON.stringify(kit.colors), JSON.stringify(kit.fonts),
      kit.tone, JSON.stringify(kit.assets),
      new Date().toISOString(),
    ]
  );
  await db.run('INSERT INTO audit_log (user_id, action, detail) VALUES (?, ?, ?)', [
    userId, 'branding.save', `project ${projectId}: ${kit.colors.length} colors, ${kit.fonts.length} fonts, ${kit.assets.length} assets`,
  ]);
  return getBrandingKit(db, projectId);
}

/** Whether the kit carries any style signal worth appending to a prompt. */
export function kitHasContent(kit: BrandingKit): boolean {
  return kit.colors.length > 0 || kit.fonts.length > 0 || kit.tone.length > 0 || kit.assets.length > 0;
}

/**
 * The style block appended to image (and future design) prompts. Plain text
 * guidance in the request's language — providers vary in how well they
 * follow it; this is influence, not enforcement.
 */
export function buildBrandPrompt(kit: BrandingKit, language: Language): string {
  const ar = language === 'ar';
  const parts: string[] = [];
  if (kit.name) parts.push(ar ? `العلامة: ${kit.name}` : `Brand: ${kit.name}`);
  if (kit.colors.length > 0) {
    const listed = kit.colors.map((c) => (c.name ? `${c.hex} (${c.name})` : c.hex)).join('، ');
    parts.push(ar ? `ألوان الهوية: ${listed}` : `Brand colors: ${listed}`);
  }
  if (kit.fonts.length > 0) {
    parts.push(ar ? `الخطوط المفضلة: ${kit.fonts.join('، ')}` : `Preferred fonts: ${kit.fonts.join(', ')}`);
  }
  if (kit.tone) parts.push(ar ? `نبرة العلامة: ${kit.tone}` : `Brand tone: ${kit.tone}`);
  if (kit.assets.length > 0) {
    const logos = kit.assets.filter((a) => a.kind === 'logo').map((a) => a.name);
    if (logos.length > 0) parts.push(ar ? `الشعار: ${logos.join('، ')}` : `Logo: ${logos.join(', ')}`);
  }
  if (parts.length === 0) return '';
  return (ar ? 'التزم بهوية المشروع البصرية في الصورة: ' : 'Follow the project brand style: ') + parts.join('؛ ') + '.';
}
