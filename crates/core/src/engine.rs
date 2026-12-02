//! 0.6.4（C）：エンジン（Blender・Godot）を、作業者が MCP で操作する。
//!
//! - 操作するのは作業者（MCP のサーバー：Blender は Blender Lab の公式、Godot は Coding-Solo/godot-mcp。どちらも人がアプリに足す見本）
//! - エディターを開くのは、アプリ。開くのは、作業用のコピーの中の .blend・Godot のプロジェクトだけ
//! - Blender は、ふだんの設定で起動する（0.6.5）。Blender Lab の MCP のアドオンは、Blender Lab の拡張の置き場所（https://lab.blender.org/）から入れるもので、
//!   その置き場所の登録は、ふだんの設定（userpref.blend）にある。設定を分けると（BLENDER_USER_CONFIG）、アドオンが見つからない。
//!   アドオンは、人が自分の Blender に入れたものを、その回だけ有効にする（--addons）。アプリは、アドオンを入れない。
//!   閉じるときは止める（ふつうの終わり方をしない）ので、その回の有効の印や --online-mode が、ふだんの設定に保存されることはない
//! - Godot には、起動ごとに設定を分ける公式の引数が無い（分けるには、Godot の本体の隣にファイルを置く「自己完結」の形が要る。人の Godot は変えない）
//! - 作業が終わったら、アプリが開いたエディターを閉じる（子の子まで）
//! - エディターの中では Python・GDScript が動き、作業用のコピーの外にも触れられる。だから、計画の承認で、作業ごとに人が許したときだけ

use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};

/// アプリが知っているエンジン（計画の needs は engine:<名前>）
pub const ENGINES: [&str; 2] = ["blender", "godot"];

pub fn valid(kind: &str) -> bool {
    ENGINES.contains(&kind)
}

/// MCP のサーバーのつなぎ先（コマンドと引数）から、どのエンジンの見本かを見分ける
pub fn server_engine(target: &str) -> Option<&'static str> {
    let lower = target.to_ascii_lowercase();
    if lower.contains("projects.blender.org/lab/blender_mcp") || lower.contains("blender_mcp") {
        Some("blender")
    } else if lower.contains("@coding-solo/godot-mcp") || lower.contains("godot-mcp") {
        Some("godot")
    } else {
        None
    }
}

/// エディターの起動のしかた
#[derive(Debug, Clone, PartialEq)]
pub struct Launch {
    pub program: PathBuf,
    pub args: Vec<String>,
    pub env: Vec<(String, String)>,
    pub cwd: PathBuf,
}

/// エディターの実行ファイルを探す（PATH と、よく入る場所。見つからなければ None。入れはしない）
pub fn find_program(kind: &str) -> Option<PathBuf> {
    let names: &[&str] = match kind {
        "blender" => &["blender"],
        "godot" => &["godot", "godot4"],
        _ => return None,
    };
    let dirs = crate::os::search_dirs();
    for name in names {
        if let Some(found) = crate::os::find_in(&dirs, &crate::os::executable_names(name)) {
            return Some(found);
        }
    }
    if kind == "blender" {
        return well_known_blender();
    }
    None
}

/// Blender の、よく入る場所（Windows：Program Files\Blender Foundation\Blender <版>\blender.exe。新しい版を選ぶ）
fn well_known_blender() -> Option<PathBuf> {
    let roots: Vec<PathBuf> = if cfg!(windows) {
        ["ProgramW6432", "ProgramFiles"].iter().filter_map(std::env::var_os).map(PathBuf::from).map(|p| p.join("Blender Foundation")).collect()
    } else if cfg!(target_os = "macos") {
        return Some(PathBuf::from("/Applications/Blender.app/Contents/MacOS/Blender")).filter(|p| p.is_file());
    } else {
        return None;
    };
    let mut found: Vec<PathBuf> =
        roots.iter().filter_map(|root| std::fs::read_dir(root).ok()).flat_map(|entries| entries.flatten().map(|e| e.path().join("blender.exe"))).filter(|p| p.is_file()).collect();
    found.sort();
    found.pop()
}

/// 人が自分の Blender に入れた、Blender Lab の MCP のアドオン（拡張の名前は mcp）の、モジュールの名前（bl_ext.<置き場所>.mcp）。
/// 見つからなければ、ディスクから入れたときの置き場所（user_default）とみなす。見るのは、フォルダの名前だけ
pub fn blender_addon_module(config_root: Option<&Path>) -> String {
    let mut repos: Vec<String> = config_root
        .and_then(|root| std::fs::read_dir(root.join("Blender Foundation").join("Blender")).ok())
        .into_iter()
        .flat_map(|versions| versions.flatten())
        .filter_map(|version| std::fs::read_dir(version.path().join("extensions")).ok())
        .flat_map(|repos| repos.flatten())
        .filter(|repo| repo.path().join("mcp").join("blender_manifest.toml").is_file())
        .filter_map(|repo| repo.file_name().to_str().map(str::to_string))
        .filter(|name| !name.is_empty() && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_'))
        .collect();
    repos.sort();
    repos.dedup();
    format!("bl_ext.{}.mcp", repos.first().map(String::as_str).unwrap_or("user_default"))
}

/// 作業用のコピーの中で、開くもの（.blend・project.godot のあるフォルダ）。深さ 2 まで、名前の順で最初のもの
fn find_inside(worktree: &Path, matches: &dyn Fn(&Path) -> bool) -> Option<PathBuf> {
    let mut level = vec![worktree.to_path_buf()];
    for _ in 0..3 {
        let mut next = Vec::new();
        for dir in &level {
            let Ok(entries) = std::fs::read_dir(dir) else { continue };
            let mut entries: Vec<PathBuf> = entries.flatten().map(|e| e.path()).collect();
            entries.sort();
            if let Some(hit) = entries.iter().find(|p| matches(p)) {
                return Some(hit.clone());
            }
            next.extend(entries.into_iter().filter(|p| p.is_dir() && !p.file_name().is_some_and(|n| n.to_string_lossy().starts_with('.'))));
        }
        level = next;
    }
    None
}

/// 作業用のコピーの中の、Godot のプロジェクト（project.godot のあるフォルダ）。深さ 2 まで。「開く」も、同じ探し方を使う
pub fn godot_project_dir(worktree: &Path) -> Option<PathBuf> {
    find_inside(worktree, &|p| p.is_file() && p.file_name().is_some_and(|n| n == "project.godot")).and_then(|project| project.parent().map(Path::to_path_buf))
}

/// エディターの起動のしかたを決める。開くものは、作業用のコピーの中だけ。Godot のプロジェクトがまだ無ければ、開かない（None）
pub fn launch_plan(kind: &str, program: &Path, worktree: &Path, addon_module: &str) -> Option<Launch> {
    match kind {
        "blender" => {
            let blend = find_inside(worktree, &|p| p.is_file() && p.extension().is_some_and(|e| e.eq_ignore_ascii_case("blend")));
            let mut args: Vec<String> = blend.map(|b| vec![b.to_string_lossy().into_owned()]).unwrap_or_default();
            // その回だけ、人が入れた MCP のアドオンを有効にする。アドオンは、ネットを使ってよい印（bpy.app.online_access）が無いと、
            // 待ち受けを始めない（「--online-mode を使って」と出す）ので、--online-mode を付ける
            args.extend(["--addons".to_string(), addon_module.to_string(), "--online-mode".to_string()]);
            Some(Launch { program: program.to_path_buf(), args, env: Vec::new(), cwd: worktree.to_path_buf() })
        }
        "godot" => {
            let dir = godot_project_dir(worktree)?;
            Some(Launch { program: program.to_path_buf(), args: vec!["--editor".into(), "--path".into(), dir.to_string_lossy().into_owned()], env: Vec::new(), cwd: dir })
        }
        _ => None,
    }
}

/// アプリが開いたエディター
pub struct Opened {
    pub kind: String,
    pub child: Child,
}

/// エディターを開く。開けたもの・開かなかった理由（人に見せる短い文）を返す
pub fn open_editors(kinds: &[String], worktree: &Path) -> (Editors, Vec<String>) {
    open_editors_with(kinds, worktree, &find_program)
}

/// エディターを開く（探し方を渡す形。テストでは、偽のエディターを渡す）
pub fn open_editors_with(kinds: &[String], worktree: &Path, find: &dyn Fn(&str) -> Option<PathBuf>) -> (Editors, Vec<String>) {
    let mut opened = Vec::new();
    let mut notes = Vec::new();
    for kind in kinds.iter().filter(|k| valid(k)) {
        let label = if kind == "blender" { "Blender" } else { "Godot" };
        let Some(program) = find(kind) else {
            notes.push(format!("{label} が見つからないので、エディターは開いていません（入れて、PATH に置いてください）"));
            continue;
        };
        let module = blender_addon_module(crate::os::home_dir().map(|h| h.join("AppData").join("Roaming")).as_deref());
        let Some(plan) = launch_plan(kind, &program, worktree, &module) else {
            notes.push(format!("{label}：作業用のコピーに、開くプロジェクトがまだ無いので、エディターは開いていません"));
            continue;
        };
        let mut command = Command::new(&plan.program);
        command.args(&plan.args).current_dir(&plan.cwd).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
        crate::agents::prepare_env(&mut command, &[]);
        for (name, value) in &plan.env {
            command.env(name, value);
        }
        match command.spawn() {
            Ok(child) => {
                notes.push(format!("{label} のエディターを開きました（作業が終わったら、アプリが閉じます）"));
                opened.push(Opened { kind: kind.clone(), child });
            }
            Err(e) => notes.push(format!("{label} を開けませんでした（{e}）")),
        }
    }
    (Editors(opened), notes)
}

/// アプリが開いたエディター。無くなるとき（作業が終わったとき・途中で失敗したときも）に、閉じる（子の子まで）
pub struct Editors(pub Vec<Opened>);

impl Editors {
    pub fn kinds(&self) -> Vec<String> {
        self.0.iter().map(|e| e.kind.clone()).collect()
    }
}

impl Drop for Editors {
    fn drop(&mut self) {
        for editor in self.0.iter_mut() {
            crate::os::kill_tree(editor.child.id());
            let _ = editor.child.kill();
            let _ = editor.child.wait();
        }
    }
}

/// 道具の引数のうち、場所らしいもの（名前に path・file・dir・project・output・blend を含む）が、作業用のコピーの外を指すか。
/// 外を指すものがあれば、その値を返す。Godot の res:// は、プロジェクトの中なので通す。user:// は、利用者のデータの場所なので断る
pub fn outside_path(arguments: &serde_json::Value, worktree: &Path) -> Option<String> {
    fn walk(value: &serde_json::Value, key: &str, worktree: &Path) -> Option<String> {
        match value {
            serde_json::Value::Object(map) => map.iter().find_map(|(k, v)| walk(v, k, worktree)),
            serde_json::Value::Array(list) => list.iter().find_map(|v| walk(v, key, worktree)),
            serde_json::Value::String(text) => {
                let lower = key.to_ascii_lowercase();
                let pathish = ["path", "file", "dir", "project", "output", "blend", "folder"].iter().any(|w| lower.contains(w));
                (pathish && !inside(text, worktree)).then(|| text.chars().take(200).collect())
            }
            _ => None,
        }
    }
    walk(arguments, "", worktree)
}

fn inside(raw: &str, worktree: &Path) -> bool {
    let text = raw.trim();
    if text.is_empty() || text.starts_with("res://") {
        return true;
    }
    if text.contains("://") || text.starts_with("~") || text.starts_with("\\\\") {
        return false;
    }
    let normalized = text.replace('\\', "/");
    let absolute = normalized.starts_with('/') || normalized.get(1..2) == Some(":");
    if !absolute {
        // 作業用のコピーからの相対：上に出なければよい
        let mut depth = 0i32;
        for part in normalized.split('/') {
            match part {
                ".." => depth -= 1,
                "" | "." => {}
                _ => depth += 1,
            }
            if depth < 0 {
                return false;
            }
        }
        return true;
    }
    let root = worktree.to_string_lossy().replace('\\', "/").trim_end_matches('/').to_string();
    let (a, b) = if cfg!(windows) { (normalized.to_ascii_lowercase(), root.to_ascii_lowercase()) } else { (normalized.clone(), root) };
    (a == b || a.starts_with(&format!("{b}/"))) && !a.split('/').any(|p| p == "..")
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn engine_servers_are_told_apart_by_their_command() {
        assert_eq!(server_engine("uvx --from git+https://projects.blender.org/lab/blender_mcp.git@dbbf836#subdirectory=mcp blender-mcp"), Some("blender"));
        assert_eq!(server_engine("npx -y @coding-solo/godot-mcp@0.1.1"), Some("godot"));
        assert_eq!(server_engine("npx -y @playwright/mcp@0.0.84"), None);
    }

    #[test]
    fn editors_open_only_what_is_inside_the_working_copy() {
        let root = crate::testdir::TestDir::new("maic-test", "engine-plan");
        let work = root.join("work");
        std::fs::create_dir_all(work.join("scenes")).unwrap();
        std::fs::write(work.join("scenes").join("cube.blend"), b"BLENDER").unwrap();
        let blender = launch_plan("blender", Path::new("blender"), &work, "bl_ext.user_default.mcp").unwrap();
        assert_eq!(blender.args[0], work.join("scenes").join("cube.blend").to_string_lossy());
        assert_eq!(&blender.args[1..], &["--addons", "bl_ext.user_default.mcp", "--online-mode"]);
        // ふだんの設定で開く（設定を分けると、Blender Lab の置き場所から入れたアドオンが見つからない）
        assert!(blender.env.is_empty());
        // Godot のプロジェクトがまだ無ければ、開かない
        assert!(launch_plan("godot", Path::new("godot"), &work, "").is_none());
        std::fs::create_dir_all(work.join("game")).unwrap();
        std::fs::write(work.join("game").join("project.godot"), "config_version=5\n").unwrap();
        let godot = launch_plan("godot", Path::new("godot"), &work, "").unwrap();
        assert_eq!(godot.args, vec!["--editor".to_string(), "--path".to_string(), work.join("game").to_string_lossy().into_owned()]);
        assert!(launch_plan("unity", Path::new("unity"), &work, "").is_none());
    }

    #[test]
    fn the_addon_module_comes_from_the_folder_the_person_installed_it_in() {
        let root = crate::testdir::TestDir::new("maic-test", "engine-addon");
        assert_eq!(blender_addon_module(Some(&root)), "bl_ext.user_default.mcp");
        let repo = root.join("Blender Foundation").join("Blender").join("5.1").join("extensions").join("blender_lab").join("mcp");
        std::fs::create_dir_all(&repo).unwrap();
        std::fs::write(repo.join("blender_manifest.toml"), "id = \"mcp\"\n").unwrap();
        assert_eq!(blender_addon_module(Some(&root)), "bl_ext.blender_lab.mcp");
    }

    #[test]
    fn tool_paths_must_stay_inside_the_working_copy() {
        let work = if cfg!(windows) { PathBuf::from("C:\\data\\run\\t1") } else { PathBuf::from("/data/run/t1") };
        let inside_abs = work.join("game").to_string_lossy().into_owned();
        assert_eq!(outside_path(&json!({ "projectPath": inside_abs, "scenePath": "res://main.tscn" }), &work), None);
        assert_eq!(outside_path(&json!({ "projectPath": "game", "output": "renders/cube.png" }), &work), None);
        assert_eq!(outside_path(&json!({ "code": "import os; os.remove('C:/x')" }), &work), None, "コードの中身は見ない（だから、人の許可が要る）");
        let outside = if cfg!(windows) { "C:\\Users\\someone\\Documents\\game" } else { "/home/someone/game" };
        assert_eq!(outside_path(&json!({ "projectPath": outside }), &work).as_deref(), Some(outside));
        assert!(outside_path(&json!({ "filepath": "../../secret.blend" }), &work).is_some());
        assert!(outside_path(&json!({ "path": "user://save.dat" }), &work).is_some());
        assert!(outside_path(&json!({ "options": { "output_dir": "~/Desktop" } }), &work).is_some());
        let sneaky = format!("{}/../t2/x.blend", work.to_string_lossy());
        assert!(outside_path(&json!({ "blend_file": sneaky }), &work).is_some());
    }
}

#[cfg(all(test, windows))]
mod editor_tests {
    use super::*;

    /// 偽のエディター（受け取った引数と、Blender の設定の場所を書いて、しばらく待つ）。開いて、閉じられるかを確かめる
    #[test]
    fn the_app_opens_a_fake_editor_in_the_working_copy_and_closes_it_when_the_task_ends() {
        let root = crate::testdir::TestDir::new("maic-test", "engine-open");
        let work = root.join("work");
        std::fs::create_dir_all(work.join("game")).unwrap();
        std::fs::write(work.join("game").join("project.godot"), "config_version=5\n").unwrap();
        std::fs::write(work.join("scene.blend"), b"BLENDER").unwrap();
        let bin = root.join("bin");
        std::fs::create_dir_all(&bin).unwrap();
        let fake = bin.join("fake-editor.cmd");
        std::fs::write(&fake, "@echo off\r\necho %* [%BLENDER_USER_CONFIG%]> \"%~dp0%~nx1.args\"\r\nping -n 60 127.0.0.1 >nul\r\n").unwrap();
        let kinds = vec!["godot".to_string(), "blender".to_string(), "unity".to_string()];
        let found = |_: &str| Some(fake.clone());
        let (editors, notes) = open_editors_with(&kinds, &work, &found);
        assert_eq!(editors.kinds(), vec!["godot".to_string(), "blender".to_string()], "知らないエンジンは、開かない");
        assert_eq!(notes.len(), 2);
        let pids: Vec<u32> = editors.0.iter().map(|e| e.child.id()).collect();
        // 引数のファイルが書かれるまで待つ（偽のエディターは、最初の引数を名前にする）
        let godot_args = bin.join("--editor.args");
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(20);
        while !godot_args.is_file() && std::time::Instant::now() < deadline {
            std::thread::sleep(std::time::Duration::from_millis(100));
        }
        while !bin.join("scene.blend.args").is_file() && std::time::Instant::now() < deadline {
            std::thread::sleep(std::time::Duration::from_millis(100));
        }
        let godot = std::fs::read_to_string(&godot_args).unwrap();
        assert!(godot.contains(&format!("--editor --path {}", work.join("game").display())), "{godot}");
        assert!(godot.contains("[]"), "Godot には、Blender の設定の場所を渡さない：{godot}");
        let blend_args = std::fs::read_dir(&bin).unwrap().flatten().map(|e| e.path()).find(|p| p.to_string_lossy().ends_with("scene.blend.args"));
        let blender = std::fs::read_to_string(blend_args.expect("Blender の偽のエディターが動いていない")).unwrap();
        assert!(blender.contains(&format!("{} --addons bl_ext.", work.join("scene.blend").display())), "{blender}");
        assert!(blender.contains("--online-mode"), "{blender}");
        assert!(blender.contains("[]"), "Blender も、ふだんの設定で開く（BLENDER_USER_CONFIG を渡さない）：{blender}");
        let cmd = std::env::var_os("SystemRoot").map(PathBuf::from).unwrap_or_else(|| PathBuf::from(r"C:\Windows")).join("System32").join("cmd.exe");
        assert!(pids.iter().all(|pid| crate::os::program_is_running(*pid, &cmd.to_string_lossy())));
        // 作業が終わる（Editors が無くなる）と、閉じる
        drop(editors);
        assert!(pids.iter().all(|pid| !crate::os::program_is_running(*pid, &cmd.to_string_lossy())));
        // 開くものが無ければ、開かない（Godot のプロジェクトが無い）
        let empty = root.join("empty");
        std::fs::create_dir_all(&empty).unwrap();
        let (none, notes) = open_editors_with(&["godot".to_string()], &empty, &found);
        assert!(none.0.is_empty());
        assert!(notes[0].contains("まだ無い"));
        // 入っていなければ、開かない
        let (none, notes) = open_editors_with(&["blender".to_string()], &work, &|_| None);
        assert!(none.0.is_empty());
        assert!(notes[0].contains("見つからない"));
    }
}
