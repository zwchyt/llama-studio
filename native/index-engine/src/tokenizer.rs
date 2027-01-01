// 分词器：与 textCore.ts 的 TOKEN_RE / tokenizeTs 完全等价。
// JS 正则：/(?<![\w-])(--?[A-Za-z][A-Za-z0-9-]*)|([A-Za-z0-9_$]+)|([\u4e00-\u9fff]+)/g
// 注意：lookbehind (?<![\w-]) 只作用于分支 1（flag），\w 为 ASCII（JS 语义）。
// 实现直接扫 UTF-8 字节，除最终输出 token 外不分配中间字符串/Vec<char>。

struct Parts<'a> {
    arr: [&'a str; 8],
    count: usize,
    extra: Vec<&'a str>,
}

impl<'a> Parts<'a> {
    fn new() -> Self {
        Self { arr: [""; 8], count: 0, extra: Vec::new() }
    }
    fn push(&mut self, s: &'a str) {
        if self.count < 8 {
            self.arr[self.count] = s;
            self.count += 1;
        } else {
            self.extra.push(s);
        }
    }
    fn iter(&self) -> impl Iterator<Item = &'a str> + '_ {
        self.arr[..self.count].iter().copied().chain(self.extra.iter().copied())
    }
}

pub fn tokenize(text: &str) -> Vec<String> {
    let b = text.as_bytes();
    let n = b.len();
    let mut out: Vec<String> = Vec::new();
    let mut i = 0usize;
    while i < n {
        let c = b[i];
        if c < 0x80 {
            // 分支 1：--?[A-Za-z][A-Za-z0-9-]*；仅此分支有 (?<![\w-])
            if c == b'-'
                && !(i > 0 && (b[i - 1].is_ascii_alphanumeric() || b[i - 1] == b'_' || b[i - 1] == b'-'))
            {
                let mut j = i + 1;
                if j < n && b[j] == b'-' {
                    j += 1;
                }
                if j < n && b[j].is_ascii_alphabetic() {
                    let mut k = j + 1;
                    while k < n && (b[k].is_ascii_alphanumeric() || b[k] == b'-') {
                        k += 1;
                    }
                    out.push(text[i..k].to_ascii_lowercase());
                    if k - j >= 2 {
                        out.push(text[j..k].to_ascii_lowercase());
                    }
                    i = k;
                    continue;
                }
            }
            // 分支 2：[A-Za-z0-9_$]+
            if c.is_ascii_alphanumeric() || c == b'_' || c == b'$' {
                let start = i;
                let mut k = i;
                while k < n && (b[k].is_ascii_alphanumeric() || b[k] == b'_' || b[k] == b'$') {
                    k += 1;
                }
                let tok = &text[start..k];
                let lower = tok.to_ascii_lowercase();
                if lower.len() >= 2 {
                    out.push(lower.clone());
                }
                // tok.split(/_+/).flatMap(驼峰拆分)，全程在 &str 切片上做
                let mut parts = Parts::new();
                let mut seg_start = 0usize;
                while seg_start <= tok.len() {
                    let seg_end = match tok[seg_start..].find('_') {
                        Some(off) => seg_start + off,
                        None => tok.len(),
                    };
                    let seg = &tok[seg_start..seg_end];
                    let sb = seg.as_bytes();
                    let mut part_start = 0usize;
                    for p in 1..sb.len() {
                        let prev = sb[p - 1];
                        let cur = sb[p];
                        if (prev.is_ascii_lowercase() || prev.is_ascii_digit()) && cur.is_ascii_uppercase() {
                            parts.push(&seg[part_start..p]);
                            part_start = p;
                        }
                    }
                    parts.push(&seg[part_start..]);
                    seg_start = seg_end + 1;
                }
                if parts.count + parts.extra.len() > 1 {
                    for p in parts.iter() {
                        if p.len() >= 2 {
                            let pl = p.to_ascii_lowercase();
                            if pl != lower {
                                out.push(pl);
                            }
                        }
                    }
                }
                i = k;
                continue;
            }
        } else if (0xE4..=0xE9).contains(&c) {
            // 分支 3：[\u4e00-\u9fff]+（UTF-8 首字节 0xE4..0xE9，每字 3 字节）
            let mut prev: Option<usize> = None;
            let mut pos = i;
            let mut count = 0usize;
            while pos < n {
                let ch = match text[pos..].chars().next() {
                    Some(ch) => ch,
                    None => break,
                };
                if ('\u{4e00}'..='\u{9fff}').contains(&ch) {
                    count += 1;
                    if let Some(p) = prev {
                        out.push(text[p..pos + ch.len_utf8()].to_string());
                    }
                    prev = Some(pos);
                    pos += ch.len_utf8();
                } else {
                    break;
                }
            }
            if count == 1 {
                out.push(text[i..pos].to_string());
            }
            if pos > i {
                i = pos;
                continue;
            }
        }
        i += 1;
    }
    out
}
