//! 守卫：平台条件（`cfg(unix)`、`cfg(windows)`、`target_os = …` 及其 `cfg!` / `cfg_attr` / 组合写法）只出现在
//! 做平台选择的 `mod.rs` 里，外加逐条登记的例外。
//!
//! 为什么：平台分支散在业务文件里时，读者要在同一个函数里来回跳着拼出「某个平台到底做什么」，改一个平台
//! 也容易碰坏另一个（曾经 `Containment` 按平台写两份定义交错在同一文件）。约定是按能力分目录、按平台分文件
//! （`posix.rs` / `macos.rs` / `linux.rs` / `windows.rs`），`mod.rs` 只用 `#[cfg]` 选择、不写逻辑分支。
//!
//! 规则：
//! - 平台文件整份属于一个平台（由选择它的 `mod.rs` 决定），文件里不再写平台条件；`posix.rs` 要按 macOS /
//!   Linux 分的部分，放进同目录的 `macos.rs` / `linux.rs`，由 `mod.rs` 选成 `platform` 交给它。
//! - 平台选择的 `mod.rs` 只能用 `#[cfg(…)]` 属性，不能用 `cfg!` 或 `cfg_attr`（那是在写逻辑分支）。
//! - 其余文件的平台条件按「(文件, 条件)」逐条登记理由；登记了但不再出现的例外同样失败。
//! - `build.rs` 在构建机上运行，它的 `cfg` 描述的是构建机而不是目标平台（交叉编译时两者不同），目标平台只能
//!   读 `CARGO_CFG_TARGET_OS`。所以它不走例外，而是一律不许出现平台条件。
//! - `tests/` 下的集成测试按平台选择用例是测试自己的事，不在守卫范围内。
//!
//! `target_arch` 不是操作系统差异，不在守卫范围内；`target_vendor`、`target_env` 实际点名了操作系统（`apple`、
//! `msvc`），算在内。只看代码：注释、字符串、字符字面量里写的条件不算。

use std::collections::BTreeSet;
use std::path::{Path, PathBuf};

/// 平台文件：文件名本身声明了它属于哪个平台。
const PLATFORM_FILE_NAMES: &[&str] = &[
    "posix.rs",
    "macos.rs",
    "linux.rs",
    "linux_seccomp.rs",
    "windows.rs",
];

/// 做平台选择的 `mod.rs`：只用 `#[cfg]` 声明子模块、选择导出或给出平台声明的缺省值。
const PLATFORM_SELECTORS: &[&str] = &[
    "src/process/containment/mod.rs",
    "src/process/exit_watch/mod.rs",
    "src/exec/child_process/mod.rs",
    "src/session/pty/mod.rs",
    "src/sandbox/mod.rs",
];

/// 带理由的例外：（文件，条件，理由）。条件写法与守卫报出的一致（`cfg(…)` / `cfg!(…)` / `cfg_attr(谓词)`，
/// 空白折叠成一个空格），同一文件里同一条件出现几次都只登记一次。
const EXCEPTIONS: &[(&str, &str, &str)] = &[
    (
        "src/main.rs",
        r#"cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))"#,
        "不支持的平台在这里编译失败，是整个程序的平台边界",
    ),
    (
        "src/bwrap.rs",
        r#"cfg(all(target_os = "linux", bwrap_available))"#,
        "Linux 专用的独立程序（cosir-bwrap）：编进了随附的 bubblewrap",
    ),
    (
        "src/bwrap.rs",
        r#"cfg(all(target_os = "linux", not(bwrap_available)))"#,
        "Linux 专用的独立程序（cosir-bwrap）：构建时跳过了 bubblewrap，只报错",
    ),
    (
        "src/bwrap.rs",
        r#"cfg(not(target_os = "linux"))"#,
        "Linux 专用的独立程序（cosir-bwrap），其他平台只编出一个报错的空壳",
    ),
    (
        "src/sandbox/policy.rs",
        r#"cfg_attr(not(any(target_os = "macos", target_os = "linux")))"#,
        "只在未实现沙箱的平台屏蔽未使用告警，不是行为分支",
    ),
    (
        "src/session/shell_integration/mod.rs",
        r#"cfg!(target_os = "macos")"#,
        "macOS 终端默认开 login shell 是使用惯例，不是操作系统能力",
    ),
    (
        "src/session/shell_integration/mod.rs",
        "cfg(unix)",
        "上面那条惯例的单测只在 POSIX shell 上跑",
    ),
];

/// 点名操作系统的条件词。
const PLATFORM_WORDS: &[&str] = &[
    "unix",
    "windows",
    "target_os",
    "target_family",
    "target_vendor",
    "target_env",
];

#[test]
fn platform_conditions_live_only_in_platform_files() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR"));
    let mut files = Vec::new();
    collect_rust_files(&root.join("src"), &mut files);
    assert!(!files.is_empty(), "no source files found under src/");

    let mut audit = Audit::new(EXCEPTIONS);
    for file in &files {
        let relative = relative_path(root, file);
        let source = std::fs::read_to_string(file).expect("read source file");
        audit.check(&relative, &source);
    }
    let build_script = std::fs::read_to_string(root.join("build.rs")).expect("read build.rs");
    audit.check_build_script("build.rs", &build_script);

    assert!(
        audit.violations.is_empty(),
        "平台条件只能写在平台选择的 mod.rs 里（平台文件 {} 整份属于一个平台，文件里不再写条件），\
         把这段差异搬进对应能力目录的平台文件；确属例外的按（文件，条件）登记理由：\n{}",
        PLATFORM_FILE_NAMES.join(" / "),
        audit.violations.join("\n")
    );
    let stale = audit.stale(PLATFORM_SELECTORS);
    assert!(
        stale.is_empty(),
        "这些放行条目已不再出现（或文件已不存在），从守卫里删掉：\n{}",
        stale.join("\n")
    );
}

/// 按规则核对各文件的平台条件，记下违规与用到的放行条目。
struct Audit<'a> {
    exceptions: &'a [(&'a str, &'a str, &'a str)],
    violations: Vec<String>,
    used_exceptions: BTreeSet<(String, String)>,
    conditioned_selectors: BTreeSet<String>,
}

impl<'a> Audit<'a> {
    fn new(exceptions: &'a [(&'a str, &'a str, &'a str)]) -> Self {
        Self {
            exceptions,
            violations: Vec::new(),
            used_exceptions: BTreeSet::new(),
            conditioned_selectors: BTreeSet::new(),
        }
    }

    fn check(&mut self, relative: &str, source: &str) {
        let hits = platform_conditions(source);
        let name = relative.rsplit('/').next().unwrap_or(relative);
        let is_selector = PLATFORM_SELECTORS.contains(&relative);
        if is_selector && !hits.is_empty() {
            self.conditioned_selectors.insert(relative.to_string());
        }
        for (line, condition) in hits {
            if PLATFORM_FILE_NAMES.contains(&name) {
                self.violations.push(format!(
                    "{relative}:{line}: {condition}（平台文件里不再写平台条件）"
                ));
            } else if is_selector {
                if !condition.starts_with("cfg(") {
                    self.violations.push(format!(
                        "{relative}:{line}: {condition}（平台选择只用 #[cfg]，不写 cfg! / cfg_attr）"
                    ));
                }
            } else if self
                .exceptions
                .iter()
                .any(|(path, allowed, _)| *path == relative && *allowed == condition)
            {
                self.used_exceptions
                    .insert((relative.to_string(), condition));
            } else {
                self.violations
                    .push(format!("{relative}:{line}: {condition}"));
            }
        }
    }

    /// `build.rs` 的 `cfg` 是构建机的平台：一律不许出现（见模块说明）。
    fn check_build_script(&mut self, relative: &str, source: &str) {
        for (line, condition) in platform_conditions(source) {
            self.violations.push(format!(
                "{relative}:{line}: {condition}（构建脚本的 cfg 是构建机的平台，读 CARGO_CFG_TARGET_OS）"
            ));
        }
    }

    /// 登记了但没用上的选择文件与例外。
    fn stale(&self, selectors: &[&str]) -> Vec<String> {
        selectors
            .iter()
            .filter(|path| !self.conditioned_selectors.contains(**path))
            .map(|path| path.to_string())
            .chain(
                self.exceptions
                    .iter()
                    .filter(|(path, condition, _)| {
                        !self
                            .used_exceptions
                            .contains(&(path.to_string(), condition.to_string()))
                    })
                    .map(|(path, condition, _)| format!("{path}: {condition}")),
            )
            .collect()
    }
}

fn collect_rust_files(dir: &Path, files: &mut Vec<PathBuf>) {
    for entry in std::fs::read_dir(dir).expect("read source directory") {
        let path = entry.expect("directory entry").path();
        if path.is_dir() {
            collect_rust_files(&path, files);
        } else if path.extension().is_some_and(|extension| extension == "rs") {
            files.push(path);
        }
    }
}

fn relative_path(root: &Path, file: &Path) -> String {
    file.strip_prefix(root)
        .expect("source file under the crate root")
        .components()
        .map(|part| part.as_os_str().to_string_lossy())
        .collect::<Vec<_>>()
        .join("/")
}

/// 找出源码里的平台条件，返回（行号，条件）。条件写成 `cfg(谓词)`、`cfg!(谓词)` 或 `cfg_attr(谓词)`（只取
/// `cfg_attr` 的第一个参数），空白折叠。条件按括号配对取完整内容，跨行、关键字与括号间有空白也认得出；
/// `cfg_attr(…, cfg(…))` 里嵌套的 `cfg` 另算一条。
fn platform_conditions(source: &str) -> Vec<(usize, String)> {
    // 在去掉注释与字面量的代码上找条件，条件原文从源码同一位置取（`code_only` 逐字符替换，下标一一对应），
    // 这样 `target_os = "linux"` 里的字符串照原样报出。
    let original: Vec<char> = source.chars().collect();
    let chars: Vec<char> = code_only(source).chars().collect();
    let mut hits = Vec::new();
    let mut index = 0;
    while index < chars.len() {
        if !is_identifier_start(chars[index]) {
            index += 1;
            continue;
        }
        let start = index;
        while index < chars.len() && is_identifier_char(chars[index]) {
            index += 1;
        }
        let word: String = chars[start..index].iter().collect();
        if word != "cfg" && word != "cfg_attr" {
            continue;
        }
        let mut cursor = skip_whitespace(&chars, index);
        let mut form = word.clone();
        if word == "cfg" && chars.get(cursor) == Some(&'!') {
            form.push('!');
            cursor = skip_whitespace(&chars, cursor + 1);
        }
        if chars.get(cursor) != Some(&'(') {
            continue;
        }
        let Some(close) = closing_paren(&chars[cursor..]) else {
            continue;
        };
        let inner: String = original[cursor + 1..cursor + close].iter().collect();
        let predicate = if word == "cfg_attr" {
            first_argument(&inner)
        } else {
            inner
        };
        if names_platform(&predicate) {
            let line = chars[..start].iter().filter(|c| **c == '\n').count() + 1;
            let predicate = predicate.split_whitespace().collect::<Vec<_>>().join(" ");
            hits.push((line, format!("{form}({predicate})")));
        }
    }
    hits.sort();
    hits
}

fn is_identifier_start(character: char) -> bool {
    character.is_alphabetic() || character == '_'
}

fn is_identifier_char(character: char) -> bool {
    character.is_alphanumeric() || character == '_'
}

fn skip_whitespace(chars: &[char], mut index: usize) -> usize {
    while chars.get(index).is_some_and(|c| c.is_whitespace()) {
        index += 1;
    }
    index
}

/// `chars` 以 `(` 开头：与它配对的 `)` 的下标。
fn closing_paren(chars: &[char]) -> Option<usize> {
    let mut depth = 0usize;
    for (index, character) in chars.iter().enumerate() {
        match character {
            '(' => depth += 1,
            ')' => {
                depth -= 1;
                if depth == 0 {
                    return Some(index);
                }
            }
            _ => {}
        }
    }
    None
}

/// 第一个顶层逗号之前的部分。
fn first_argument(arguments: &str) -> String {
    let mut depth = 0usize;
    for (index, character) in arguments.char_indices() {
        match character {
            '(' => depth += 1,
            ')' => depth = depth.saturating_sub(1),
            ',' if depth == 0 => return arguments[..index].to_string(),
            _ => {}
        }
    }
    arguments.to_string()
}

/// 条件里是否点名了操作系统（`PLATFORM_WORDS`）。
fn names_platform(condition: &str) -> bool {
    condition
        .split(|character: char| !is_identifier_char(character))
        .any(|word| PLATFORM_WORDS.contains(&word))
}

/// 把注释（行注释、可嵌套的块注释、文档注释）、字符串（普通、字节、C、原始字符串）与字符字面量的内容
/// 换成空格，换行保留，行号不变；其余代码原样保留。生命周期 `'a` 不是字符字面量，不吞后文。
fn code_only(source: &str) -> String {
    let chars: Vec<char> = source.chars().collect();
    let mut out = String::with_capacity(source.len());
    let blank = |out: &mut String, text: &[char]| {
        for character in text {
            out.push(if *character == '\n' { '\n' } else { ' ' });
        }
    };
    let mut index = 0;
    while index < chars.len() {
        let rest = &chars[index..];
        // 行注释（含 `///`、`//!`）。
        if rest.starts_with(&['/', '/']) {
            let end = rest.iter().position(|c| *c == '\n').unwrap_or(rest.len());
            blank(&mut out, &rest[..end]);
            index += end;
            continue;
        }
        // 块注释，可嵌套。
        if rest.starts_with(&['/', '*']) {
            let mut depth = 0usize;
            let mut cursor = 0;
            while cursor < rest.len() {
                if rest[cursor..].starts_with(&['/', '*']) {
                    depth += 1;
                    cursor += 2;
                } else if rest[cursor..].starts_with(&['*', '/']) {
                    depth -= 1;
                    cursor += 2;
                    if depth == 0 {
                        break;
                    }
                } else {
                    cursor += 1;
                }
            }
            blank(&mut out, &rest[..cursor.min(rest.len())]);
            index += cursor;
            continue;
        }
        if is_identifier_start(rest[0]) {
            let mut end = 0;
            while end < rest.len() && is_identifier_char(rest[end]) {
                end += 1;
            }
            let word: String = rest[..end].iter().collect();
            // 原始字符串：r"…"、r#"…"#、br…、cr…。
            if matches!(word.as_str(), "r" | "br" | "cr") {
                let hashes = rest[end..].iter().take_while(|c| **c == '#').count();
                if rest.get(end + hashes) == Some(&'"') {
                    let body = end + hashes + 1;
                    let mut cursor = body;
                    let close = loop {
                        if cursor >= rest.len() {
                            break rest.len();
                        }
                        if rest[cursor] == '"'
                            && rest[cursor + 1..].iter().take_while(|c| **c == '#').count()
                                >= hashes
                        {
                            break cursor + 1 + hashes;
                        }
                        cursor += 1;
                    };
                    blank(&mut out, &rest[..close]);
                    index += close;
                    continue;
                }
            }
            // 带前缀的普通字符串 / 字节字面量：b"…"、c"…"、b'…'。前缀照抄，字面量交给下面的分支。
            out.extend(&rest[..end]);
            index += end;
            continue;
        }
        if rest[0] == '"' {
            let mut cursor = 1;
            while cursor < rest.len() && rest[cursor] != '"' {
                cursor += if rest[cursor] == '\\' { 2 } else { 1 };
            }
            let close = (cursor + 1).min(rest.len());
            blank(&mut out, &rest[..close]);
            index += close;
            continue;
        }
        if rest[0] == '\'' {
            // 字符字面量：'\…' 或 'x'；否则是生命周期 / 标签，原样保留。
            let close = if rest.get(1) == Some(&'\\') {
                let mut cursor = 2;
                while cursor < rest.len() && rest[cursor] != '\'' {
                    cursor += if rest[cursor] == '\\' { 2 } else { 1 };
                }
                Some((cursor + 1).min(rest.len()))
            } else if rest.get(2) == Some(&'\'') {
                Some(3)
            } else {
                None
            };
            if let Some(close) = close {
                blank(&mut out, &rest[..close]);
                index += close;
                continue;
            }
        }
        out.push(rest[0]);
        index += 1;
    }
    out
}

#[test]
fn recognizes_platform_conditions_and_ignores_others() {
    let source = "#[cfg(all(\n    test,\n    unix\n))]\nmod a {}\n\
        // #[cfg(windows)] only mentioned\n\
        let x = cfg!(target_os = \"macos\");\n\
        #[cfg(target_arch = \"x86_64\")]\n\
        #[cfg_attr(not(windows), allow(dead_code))]\n\
        #[cfg(test)]\n";
    let hits = platform_conditions(source);
    assert_eq!(
        hits,
        vec![
            (1, "cfg(all( test, unix ))".to_string()),
            (7, r#"cfg!(target_os = "macos")"#.to_string()),
            (9, "cfg_attr(not(windows))".to_string()),
        ]
    );
}

/// 绕过写法：组合条件、宏、cfg_attr、空白、vendor / env 都要认出来。
#[test]
fn catches_evasive_spellings() {
    for source in [
        r#"#[cfg(all(unix, not(target_os = "macos")))] fn f() {}"#,
        r#"let linux = cfg!(target_os = "linux");"#,
        r#"#[cfg_attr(target_os = "linux", path = "linux_impl.rs")] mod imp;"#,
        "#[cfg (windows)] fn f() {}",
        "if cfg ! (unix) {}",
        r#"#[cfg(target_vendor = "apple")] fn f() {}"#,
        r#"#[cfg(target_env = "msvc")] fn f() {}"#,
        r#"#[cfg(target_family = "unix")] fn f() {}"#,
        r#"#[cfg_attr(test, cfg(target_os = "linux"))] fn f() {}"#,
    ] {
        assert!(
            !platform_conditions(source).is_empty(),
            "must catch: {source}"
        );
    }
}

/// 注释、字符串、字符字面量里的条件不算；但字面量结束后的真实条件仍要认出来，生命周期不吞后文。
#[test]
fn ignores_comments_strings_and_chars() {
    let ignored = [
        "/* #[cfg(unix)] */ fn f() {}",
        "/* outer /* inner */ cfg(unix) */ fn f() {}",
        "/// cfg(windows)\nfn f() {}",
        "//! cfg!(target_os = \"linux\")\n",
        r#"let s = "cfg(unix)";"#,
        r#"let s = "escaped \" cfg(unix)";"#,
        r###"let s = r#"cfg!(windows) "quoted""#;"###,
        r#"let s = b"cfg(unix)";"#,
        r#"let s = br"cfg(unix)";"#,
    ];
    for source in ignored {
        assert!(
            platform_conditions(source).is_empty(),
            "must ignore: {source}"
        );
    }
    for source in [
        "let q = '\"'; #[cfg(unix)] fn f() {}",
        "let q = '\\''; #[cfg(unix)] fn f() {}",
        "fn f<'a>(x: &'a str) {} #[cfg(unix)] fn g() {}",
        "/* note */ #[cfg(unix)] fn f() {}",
    ] {
        assert_eq!(
            platform_conditions(source).len(),
            1,
            "must still catch after literal: {source}"
        );
    }
}

/// 平台文件不写条件；选择文件只用 `#[cfg]`；例外按（文件，条件）认、不能借给别的文件或别的条件；
/// 过期例外报出来；构建脚本一律不许。
#[test]
fn audit_rules() {
    let exceptions: &[(&str, &str, &str)] = &[
        ("src/a.rs", "cfg(unix)", "test"),
        ("src/gone.rs", "cfg(windows)", "test"),
    ];
    let mut audit = Audit::new(exceptions);
    audit.check("src/x/posix.rs", "#[cfg(target_os = \"linux\")] use a;");
    audit.check(
        "src/sandbox/mod.rs",
        "#[cfg(unix)] mod posix;\nlet a = cfg!(unix);",
    );
    audit.check(
        "src/a.rs",
        "#[cfg(unix)] fn f() {}\n#[cfg(windows)] fn g() {}",
    );
    audit.check("src/b.rs", "#[cfg(unix)] fn f() {}");
    audit.check_build_script("build.rs", "#[cfg(unix)] fn f() {}");
    let violations = audit.violations.join("\n");
    assert!(violations.contains("src/x/posix.rs:1"), "{violations}");
    assert!(violations.contains("src/sandbox/mod.rs:2"), "{violations}");
    assert!(!violations.contains("src/sandbox/mod.rs:1"), "{violations}");
    assert!(
        violations.contains("src/a.rs:2: cfg(windows)"),
        "{violations}"
    );
    assert!(!violations.contains("src/a.rs:1"), "{violations}");
    assert!(violations.contains("src/b.rs:1"), "{violations}");
    assert!(violations.contains("build.rs:1"), "{violations}");
    let stale = audit.stale(&["src/sandbox/mod.rs", "src/empty/mod.rs"]);
    assert_eq!(
        stale,
        vec![
            "src/empty/mod.rs".to_string(),
            "src/gone.rs: cfg(windows)".to_string()
        ]
    );
}
