/**
 * Amiri Regular (v1.002) — Arabic-capable TrueType font, embedded as base64
 * for the PDF exporter.
 *
 * Source: https://github.com/google/fonts (ofl/amiri/Amiri-Regular.ttf)
 * Copyright 2010-2022 The Amiri Project Authors (https://github.com/aliftype/amiri).
 * Licensed under the SIL Open Font License, Version 1.1 — see OFL-Amiri.txt
 * next to this file. Embedding the font in generated documents is permitted
 * by the OFL (the font remains reserved; documents are not).
 *
 * Why base64 as a source file: the platform ships with zero runtime
 * dependencies and reads no binary assets at build time, so the font travels
 * as a string constant and is decoded once at first use (~431 KB).
 * Honest trade-off: the full font is embedded in every exported PDF
 * (no subsetting yet), adding ~431 KB per file.
 */
export const AMIRI_REGULAR_BASE64 =
