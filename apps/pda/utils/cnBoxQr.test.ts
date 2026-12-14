import { describe, expect, it } from "vitest";
import { parseCnKoaCartonCheck } from "./cnBoxQr";

// KOA carton-check QR (KOA's own system, colon-delimited):
// "KOACartonCheck:I<invoice>:C<ctn>:Q<qty>" — the I/C prefixes don't match the
// bare invoice_no / numeric ctn_no stored on the task lines, so the parser
// strips them. Real-world sample: SH-KOA-20261211-01, invoice I2026036763,
// carton C5660, box qty 68000.
describe("parseCnKoaCartonCheck", () => {
  it("parses a real KOA carton-check QR", () => {
    expect(parseCnKoaCartonCheck("KOACartonCheck:I2026036763:C5660:Q68000")).toEqual({
      invoiceNo: "2026036763",
      ctnNo: "5660",
      qty: 68000,
    });
  });

  it("tolerates KOA's leading colon (real labels open with ':')", () => {
    expect(parseCnKoaCartonCheck(":KOACartonCheck:I2026036763:C5660:Q68000")).toEqual({
      invoiceNo: "2026036763",
      ctnNo: "5660",
      qty: 68000,
    });
    expect(parseCnKoaCartonCheck("::KOACartonCheck:I2026036763:C5660:Q68000")).toEqual({
      invoiceNo: "2026036763",
      ctnNo: "5660",
      qty: 68000,
    });
  });

  it("tolerates surrounding whitespace", () => {
    expect(parseCnKoaCartonCheck("  KOACartonCheck:I2026036763:C5660:Q68000  ")).toEqual({
      invoiceNo: "2026036763",
      ctnNo: "5660",
      qty: 68000,
    });
  });

  it("rejects non-KOA payloads (part labels, printed carton QRs, plain ctn)", () => {
    expect(parseCnKoaCartonCheck("0;2026036763;1;2;68000;KOA+TLR3AWDTE 2L00F")).toBeNull();
    expect(parseCnKoaCartonCheck("5660")).toBeNull();
    expect(parseCnKoaCartonCheck("KOACartonCheck:I2026036763:C5660")).toBeNull();
    expect(parseCnKoaCartonCheck("CartonCheck:I2026036763:C5660:Q68000")).toBeNull();
  });

  it("rejects malformed fields", () => {
    expect(parseCnKoaCartonCheck("KOACartonCheck:I:C5660:Q68000")).toBeNull(); // empty invoice
    expect(parseCnKoaCartonCheck("KOACartonCheck:I2026036763:C:Q68000")).toBeNull(); // empty ctn
    expect(parseCnKoaCartonCheck("KOACartonCheck:I2026036763:C5660:Q")).toBeNull(); // missing qty
    expect(parseCnKoaCartonCheck("KOACartonCheck:I2026036763:C5660:Q0")).toBeNull(); // qty 0
    expect(parseCnKoaCartonCheck("KOACartonCheck:I2026036763:C05660:Q68000")).toEqual({ invoiceNo: "2026036763", ctnNo: "5660", qty: 68000 }); // digits: leading zero → normalized
    expect(parseCnKoaCartonCheck("KOACartonCheck:I2026036763:CW9938:Q68000")).toEqual({ invoiceNo: "2026036763", ctnNo: "W9938", qty: 68000 }); // alpha ctn → kept, upper-cased
    expect(parseCnKoaCartonCheck("KOACARTONCHECK:I2026036763:C5660:Q68000")).toBeNull(); // case-sensitive prefix
  });
});
