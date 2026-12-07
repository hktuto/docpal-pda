import { describe, expect, it } from 'vitest';
import {
  isUnexpectedSymbology,
  mlKitFormatToSymbology,
  normalizeSymbologyName,
} from '../utils/scannerSymbology';

describe('normalizeSymbologyName', () => {
  it('maps common platform spellings to xcheng display names', () => {
    expect(normalizeSymbologyName('QR Code')).toBe('QR CODE');
    expect(normalizeSymbologyName('qrcode')).toBe('QR CODE');
    expect(normalizeSymbologyName('PDF417')).toBe('PDF417');
    expect(normalizeSymbologyName('pdf-417')).toBe('PDF417');
    expect(normalizeSymbologyName('Data Matrix')).toBe('DATA MATRIX');
    expect(normalizeSymbologyName('datamatrix')).toBe('DATA MATRIX');
    expect(normalizeSymbologyName('Interleaved 2 of 5')).toBe('ITF25');
    expect(normalizeSymbologyName('Code 128')).toBe('Code128');
    expect(normalizeSymbologyName('AZTEC')).toBe('AZTEC');
  });

  it('maps AIM code identifiers', () => {
    expect(normalizeSymbologyName(']Q1')).toBe('QR CODE');
    expect(normalizeSymbologyName(']L0')).toBe('PDF417');
    expect(normalizeSymbologyName(']d2')).toBe('DATA MATRIX');
    expect(normalizeSymbologyName(']C1')).toBe('Code128');
    expect(normalizeSymbologyName(']I0')).toBe('ITF25');
  });

  it('returns null for unknown/ambiguous/empty values', () => {
    expect(normalizeSymbologyName(null)).toBeNull();
    expect(normalizeSymbologyName(undefined)).toBeNull();
    expect(normalizeSymbologyName('')).toBeNull();
    expect(normalizeSymbologyName('  ')).toBeNull();
    expect(normalizeSymbologyName('some-weird-format')).toBeNull();
    expect(normalizeSymbologyName(']X0')).toBeNull(); // AIM "unknown/other" family
    expect(normalizeSymbologyName(']E0')).toBeNull(); // EAN/UPC family — too coarse
  });
});

describe('mlKitFormatToSymbology', () => {
  it('maps the fleet-observed QR format and the ML Kit documented constants', () => {
    expect(mlKitFormatToSymbology('4')).toBe('QR CODE'); // fleet-observed QR (QR_CODE_FORMAT)
    expect(mlKitFormatToSymbology('256')).toBe('QR CODE'); // ML Kit FORMAT_QR_CODE
    expect(mlKitFormatToSymbology('2048')).toBe('PDF417');
    expect(mlKitFormatToSymbology('16')).toBe('DATA MATRIX');
    expect(mlKitFormatToSymbology('128')).toBe('ITF25');
    expect(mlKitFormatToSymbology('1')).toBe('Code128');
  });

  it('returns null for unknown/OCR-only captures', () => {
    expect(mlKitFormatToSymbology('0')).toBeNull();
    expect(mlKitFormatToSymbology(null)).toBeNull();
    expect(mlKitFormatToSymbology(undefined)).toBeNull();
    expect(mlKitFormatToSymbology('99999')).toBeNull();
  });
});

describe('isUnexpectedSymbology', () => {
  it('rejects a QR scan when the locked brand expects only PDF417 (BUG-072 repro)', () => {
    expect(isUnexpectedSymbology('QR CODE', ['PDF417'])).toBe(true);
    expect(isUnexpectedSymbology(']Q1', ['PDF417'])).toBe(true);
    expect(isUnexpectedSymbology('qrcode', ['PDF417'])).toBe(true);
  });

  it('accepts the expected symbology (alias spellings on both sides normalize)', () => {
    expect(isUnexpectedSymbology('PDF417', ['PDF417'])).toBe(false);
    expect(isUnexpectedSymbology('pdf417', ['PDF417'])).toBe(false);
    expect(isUnexpectedSymbology('QR CODE', ['QR CODE', 'DATA MATRIX'])).toBe(false);
  });

  it('never gates when the brand has no whitelist data', () => {
    expect(isUnexpectedSymbology('QR CODE', null)).toBe(false);
    expect(isUnexpectedSymbology('QR CODE', undefined)).toBe(false);
    expect(isUnexpectedSymbology('QR CODE', [])).toBe(false);
  });

  it('never gates when the symbology is unknown or unmapped', () => {
    expect(isUnexpectedSymbology(null, ['PDF417'])).toBe(false);
    expect(isUnexpectedSymbology(undefined, ['PDF417'])).toBe(false);
    expect(isUnexpectedSymbology('mystery-format', ['PDF417'])).toBe(false);
  });
});
