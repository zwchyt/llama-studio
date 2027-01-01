// 文本 token 估算（CJK 加权）：与 shared/contextGuard.ts 的 estimateTextTokens 逐位一致。
// 输入按 UTF-16 码元处理（JS String.length / charCodeAt 语义），经 JsString::into_utf16 零转码取得。
pub fn estimate_units(units: &[u16]) -> u32 {
    if units.is_empty() {
        return 0;
    }
    let mut ascii = 0.0f64;
    let mut cjk = 0.0f64;
    for &c in units {
        if c < 0x80 {
            ascii += 1.0;
        } else if (0x4e00..=0x9fff).contains(&c) {
            cjk += 1.0;
        } else {
            ascii += 0.5;
        }
    }
    (ascii * 0.3 + cjk * 1.6).ceil() as u32 + 2
}
