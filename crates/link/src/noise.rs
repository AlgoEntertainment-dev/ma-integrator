//! 暗号化の部分。Noise の IK という型（`Noise_IK_25519_ChaChaPoly_SHA256`）を使う。
//!
//! - つなぐ側（端末）は、つなぎ先（エンジン）の公開鍵を、先に知っている（組み合わせのときに、QR コードなどで受け取る）
//! - つなぐ側の公開鍵は、暗号化されて、エンジンに届く。エンジンは、それが「組み合わせ済みの端末」のものかを確かめる
//! - 握手が済んだあとのやり取りは、全部、暗号化される。途中（中継のサーバーを含む）では、読めないし、書き換えも、使い回しも、できない
//!
//! 通り道に流すのは「枠」（バイトの列）。先頭の1バイトが種類：1＝握手（つなぐ側から）、2＝握手（返事）、3＝暗号化された中身。
//! 大きな中身は、小さく分けて、いくつかの枠で送る。
//!
//! 暗号化された枠には、通し番号（8バイト）を付ける。中継のサーバーは、枠の届く順番を保証しないので、
//! 受け取る側は、番号の順に並べ直してから開ける。同じ番号の枠が、もう一度届いても（使い回し）、開けない。

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;

use snow::{Builder, HandshakeState, StatelessTransportState};

const PATTERN: &str = "Noise_IK_25519_ChaChaPoly_SHA256";
/// 取り決めの名前と版。両側で同じでなければ、握手が通らない
const PROLOGUE: &[u8] = b"maic-link/1";

pub const FRAME_INIT: u8 = 1;
pub const FRAME_REPLY: u8 = 2;
pub const FRAME_DATA: u8 = 3;

/// 1つの枠に入れる中身の大きさ（バイト）。中継のサーバーが、文字に直して運べる大きさに収める
pub const FRAGMENT: usize = 16 * 1024;
/// 受け取る枠の大きさの上限
pub const MAX_FRAME: usize = FRAGMENT + 64;
/// 順番が入れ替わって届いた枠を、取っておける数。これを超えたら、その通り道は、あきらめる（つなぎ直す）
pub const MAX_PENDING: usize = 256;
/// 分けて届いた中身を、つなぎ直したときの大きさの上限（これを超えるものは、受け取らない）
pub const MAX_MESSAGE: usize = 8 * 1024 * 1024;

pub const ERR_CRYPTO: &str = "link_crypto_failed";
pub const ERR_TOO_LARGE: &str = "link_message_too_large";

/// 鍵の組（X25519）。秘密鍵は、その端末・そのエンジンから、外に出さない
#[derive(Clone)]
pub struct Keypair {
    pub private: [u8; 32],
    pub public: [u8; 32],
}

impl std::fmt::Debug for Keypair {
    /// 秘密鍵は、記録に出さない
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "Keypair({})", fingerprint(&self.public))
    }
}

fn to_32(bytes: &[u8]) -> Result<[u8; 32], String> {
    bytes.try_into().map_err(|_| ERR_CRYPTO.to_string())
}

impl Keypair {
    pub fn generate() -> Result<Keypair, String> {
        let pair = Builder::new(PATTERN.parse().map_err(|_| ERR_CRYPTO)?).generate_keypair().map_err(|_| ERR_CRYPTO)?;
        Ok(Keypair { private: to_32(&pair.private)?, public: to_32(&pair.public)? })
    }

    /// 保存するときの形（秘密鍵と公開鍵を、文字にしたもの）
    pub fn to_text(&self) -> String {
        format!("{}.{}", URL_SAFE_NO_PAD.encode(self.private), URL_SAFE_NO_PAD.encode(self.public))
    }

    pub fn from_text(text: &str) -> Result<Keypair, String> {
        let (private, public) = text.trim().split_once('.').ok_or(ERR_CRYPTO)?;
        Ok(Keypair { private: decode_key(private)?, public: decode_key(public)? })
    }
}

/// 公開鍵を、文字にする・文字から戻す
pub fn encode_key(key: &[u8; 32]) -> String {
    URL_SAFE_NO_PAD.encode(key)
}

pub fn decode_key(text: &str) -> Result<[u8; 32], String> {
    to_32(&URL_SAFE_NO_PAD.decode(text.trim()).map_err(|_| ERR_CRYPTO)?)
}

/// 公開鍵から作る、短い名前（16進で32文字）。端末やエンジンを見分けるのに使う。秘密ではない
pub fn fingerprint(public: &[u8; 32]) -> String {
    Sha256::digest(public)[..16].iter().map(|b| format!("{b:02x}")).collect()
}

fn builder(local: &Keypair) -> Result<Builder<'_>, String> {
    Ok(Builder::new(PATTERN.parse().map_err(|_| ERR_CRYPTO)?).local_private_key(&local.private).prologue(PROLOGUE))
}

/// 握手の途中（つなぐ側）
pub struct Initiator(HandshakeState);

impl Initiator {
    /// つなぐ側が、握手を始める。返すのは、最初に送る枠
    pub fn start(local: &Keypair, remote_public: &[u8; 32]) -> Result<(Initiator, Vec<u8>), String> {
        let mut state = builder(local)?.remote_public_key(remote_public).build_initiator().map_err(|_| ERR_CRYPTO)?;
        let mut buffer = vec![0u8; 256];
        let len = state.write_message(&[], &mut buffer).map_err(|_| ERR_CRYPTO)?;
        let mut frame = vec![FRAME_INIT];
        frame.extend_from_slice(&buffer[..len]);
        Ok((Initiator(state), frame))
    }

    /// 返事の枠を受け取って、握手を終える
    pub fn finish(mut self, frame: &[u8]) -> Result<Channel, String> {
        if frame.first() != Some(&FRAME_REPLY) || frame.len() > MAX_FRAME {
            return Err(ERR_CRYPTO.into());
        }
        let mut buffer = vec![0u8; 256];
        self.0.read_message(&frame[1..], &mut buffer).map_err(|_| ERR_CRYPTO)?;
        Ok(Channel::new(self.0.into_stateless_transport_mode().map_err(|_| ERR_CRYPTO)?))
    }
}

/// つながれる側（エンジン）が、最初の枠を受け取る。返すのは、相手の公開鍵と、返事の枠と、暗号化された通り道。
/// 相手が「組み合わせ済みの端末」かどうかは、呼び出す側が、返ってきた公開鍵で確かめること
pub fn accept(local: &Keypair, frame: &[u8]) -> Result<([u8; 32], Vec<u8>, Channel), String> {
    if frame.first() != Some(&FRAME_INIT) || frame.len() > MAX_FRAME {
        return Err(ERR_CRYPTO.into());
    }
    let mut state = builder(local)?.build_responder().map_err(|_| ERR_CRYPTO)?;
    let mut buffer = vec![0u8; 256];
    state.read_message(&frame[1..], &mut buffer).map_err(|_| ERR_CRYPTO)?;
    let remote = to_32(state.get_remote_static().ok_or(ERR_CRYPTO)?)?;
    let len = state.write_message(&[], &mut buffer).map_err(|_| ERR_CRYPTO)?;
    let mut reply = vec![FRAME_REPLY];
    reply.extend_from_slice(&buffer[..len]);
    Ok((remote, reply, Channel::new(state.into_stateless_transport_mode().map_err(|_| ERR_CRYPTO)?)))
}

/// 握手が済んだあとの、暗号化された通り道
pub struct Channel {
    state: StatelessTransportState,
    /// 次に送る枠の、通し番号
    send_seq: u64,
    /// 次に開ける枠の、通し番号（これより前の番号の枠は、もう開けたので、受け取らない）
    recv_seq: u64,
    /// 先に届いてしまった、あとの番号の枠
    pending: BTreeMap<u64, Vec<u8>>,
    /// 分けて届いている途中の中身
    partial: Vec<u8>,
}

impl Channel {
    fn new(state: StatelessTransportState) -> Channel {
        Channel { state, send_seq: 0, recv_seq: 0, pending: BTreeMap::new(), partial: Vec::new() }
    }

    /// 中身を暗号化して、送る枠の並びにする（大きな中身は、いくつかに分ける）
    pub fn seal(&mut self, message: &[u8]) -> Result<Vec<Vec<u8>>, String> {
        if message.len() > MAX_MESSAGE {
            return Err(ERR_TOO_LARGE.into());
        }
        let mut frames = Vec::new();
        let mut chunks = message.chunks(FRAGMENT).peekable();
        // 空の中身も、1つの枠として送る
        if chunks.peek().is_none() {
            frames.push(self.seal_one(&[], false)?);
        }
        while let Some(chunk) = chunks.next() {
            frames.push(self.seal_one(chunk, chunks.peek().is_some())?);
        }
        Ok(frames)
    }

    fn seal_one(&mut self, chunk: &[u8], more: bool) -> Result<Vec<u8>, String> {
        let mut plain = Vec::with_capacity(chunk.len() + 1);
        plain.push(u8::from(more));
        plain.extend_from_slice(chunk);
        let mut buffer = vec![0u8; plain.len() + 32];
        // 通し番号は、暗号の「1回きりの数」としても使う（同じ番号を、2回は使わない）
        let seq = self.send_seq;
        self.send_seq = seq.checked_add(1).ok_or(ERR_CRYPTO)?;
        let len = self.state.write_message(seq, &plain, &mut buffer).map_err(|_| ERR_CRYPTO)?;
        let mut frame = Vec::with_capacity(len + 9);
        frame.push(FRAME_DATA);
        frame.extend_from_slice(&seq.to_be_bytes());
        frame.extend_from_slice(&buffer[..len]);
        Ok(frame)
    }

    /// 届いた枠を受け取る。番号の順に開けて、そろった中身を、順番どおりに返す（まだそろっていなければ、空）。
    /// - 先に届いた、あとの番号の枠は、取っておく（中継は、順番を保証しない）
    /// - もう開けた番号の枠（使い回し）は、開けずに捨てる
    /// - 書き換えられた枠は、開けられずに、エラーになる（その通り道は、もう使わないこと）
    pub fn open(&mut self, frame: &[u8]) -> Result<Vec<Vec<u8>>, String> {
        if frame.first() != Some(&FRAME_DATA) || frame.len() > MAX_FRAME + 8 || frame.len() < 9 {
            return Err(ERR_CRYPTO.into());
        }
        let seq = u64::from_be_bytes(frame[1..9].try_into().map_err(|_| ERR_CRYPTO)?);
        if seq < self.recv_seq || self.pending.contains_key(&seq) {
            return Ok(Vec::new());
        }
        if seq != self.recv_seq {
            // 番号が飛びすぎている枠や、取っておく数を超える枠は、受け取らない
            if seq - self.recv_seq > MAX_PENDING as u64 || self.pending.len() >= MAX_PENDING {
                return Err(ERR_CRYPTO.into());
            }
            self.pending.insert(seq, frame[9..].to_vec());
            return Ok(Vec::new());
        }
        let mut messages = Vec::new();
        let mut next = Some(frame[9..].to_vec());
        while let Some(cipher) = next {
            let mut buffer = vec![0u8; cipher.len()];
            let len = self.state.read_message(self.recv_seq, &cipher, &mut buffer).map_err(|_| ERR_CRYPTO)?;
            if len == 0 {
                return Err(ERR_CRYPTO.into());
            }
            self.recv_seq += 1;
            if self.partial.len() + len - 1 > MAX_MESSAGE {
                return Err(ERR_TOO_LARGE.into());
            }
            self.partial.extend_from_slice(&buffer[1..len]);
            if buffer[0] & 1 == 0 {
                messages.push(std::mem::take(&mut self.partial));
            }
            next = self.pending.remove(&self.recv_seq);
        }
        Ok(messages)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pair() -> (Channel, Channel, [u8; 32], Keypair) {
        let engine = Keypair::generate().unwrap();
        let device = Keypair::generate().unwrap();
        let (initiator, first) = Initiator::start(&device, &engine.public).unwrap();
        let (seen, reply, engine_side) = accept(&engine, &first).unwrap();
        let device_side = initiator.finish(&reply).unwrap();
        (device_side, engine_side, seen, device)
    }

    #[test]
    fn both_sides_agree_and_the_engine_learns_who_is_connecting() {
        let (mut device, mut engine, seen, device_keys) = pair();
        // エンジンは、握手の中で、相手の公開鍵を知る（これで、組み合わせ済みの端末かを確かめる）
        assert_eq!(seen, device_keys.public);
        let frames = device.seal("こんにちは".as_bytes()).unwrap();
        assert_eq!(frames.len(), 1);
        assert_eq!(engine.open(&frames[0]).unwrap(), vec!["こんにちは".as_bytes().to_vec()]);
        let back = engine.seal(b"ok").unwrap();
        assert_eq!(device.open(&back[0]).unwrap(), vec![b"ok".to_vec()]);
        // 空の中身も、送れる
        let empty = device.seal(&[]).unwrap();
        assert_eq!(engine.open(&empty[0]).unwrap(), vec![Vec::<u8>::new()]);
    }

    #[test]
    fn large_messages_are_split_and_put_back_together() {
        let (mut device, mut engine, _, _) = pair();
        let message: Vec<u8> = (0..FRAGMENT * 3 + 123).map(|i| (i % 251) as u8).collect();
        let frames = device.seal(&message).unwrap();
        assert_eq!(frames.len(), 4);
        assert!(frames.iter().all(|f| f.len() <= MAX_FRAME));
        let mut got = Vec::new();
        for frame in &frames {
            got.extend(engine.open(frame).unwrap());
        }
        assert_eq!(got, vec![message]);
        assert_eq!(device.seal(&vec![0u8; MAX_MESSAGE + 1]).unwrap_err(), ERR_TOO_LARGE);
    }

    #[test]
    fn nobody_in_the_middle_can_read_or_change_and_a_replayed_frame_is_never_opened_twice() {
        let (mut device, mut engine, _, _) = pair();
        let secret = "計画を承認します：API のキーは sk-not-here";
        let frame = device.seal(secret.as_bytes()).unwrap().remove(0);
        // 途中で見えるのは、暗号化されたバイトだけ
        assert!(!String::from_utf8_lossy(&frame).contains("承認"));
        // 書き換えた枠は、開けられない
        let mut changed = frame.clone();
        let last = changed.len() - 1;
        changed[last] ^= 1;
        assert_eq!(engine.open(&changed).unwrap_err(), ERR_CRYPTO);
        // 通し番号を書き換えても、開けられない（番号は、暗号の一部になっている）
        let (mut device, mut engine, _, _) = pair();
        let first = device.seal(b"1").unwrap().remove(0);
        let mut renumbered = device.seal(b"2").unwrap().remove(0);
        renumbered[8] = 0;
        assert_eq!(engine.open(&renumbered).unwrap_err(), ERR_CRYPTO);
        // 正しい枠は、開けられる。同じ枠を、もう一度送っても（使い回し）、2回めは、開けずに捨てる
        let (mut device, mut engine, _, _) = pair();
        let first_again = device.seal(b"1").unwrap().remove(0);
        assert_eq!(engine.open(&first_again).unwrap(), vec![b"1".to_vec()]);
        assert!(engine.open(&first_again).unwrap().is_empty());
        let _ = first;
    }

    #[test]
    fn frames_that_arrive_out_of_order_are_put_back_in_order() {
        // 中継のサーバーは、枠の届く順番を保証しない。受け取る側が、番号の順に並べ直す
        let (mut device, mut engine, _, _) = pair();
        let a = device.seal(b"a").unwrap().remove(0);
        let b = device.seal(b"b").unwrap().remove(0);
        let c = device.seal(b"c").unwrap().remove(0);
        assert!(engine.open(&c).unwrap().is_empty());
        assert!(engine.open(&b).unwrap().is_empty());
        // 先に届いた枠を、もう一度送られても、増えない
        assert!(engine.open(&c).unwrap().is_empty());
        assert_eq!(engine.open(&a).unwrap(), vec![b"a".to_vec(), b"b".to_vec(), b"c".to_vec()]);
        // 分けて送った大きな中身も、順番が入れ替わって届いて、元どおりに戻る
        let big: Vec<u8> = (0..FRAGMENT * 2 + 5).map(|i| (i % 7) as u8).collect();
        let mut frames = device.seal(&big).unwrap();
        frames.reverse();
        let mut got = Vec::new();
        for frame in &frames {
            got.extend(engine.open(frame).unwrap());
        }
        assert_eq!(got, vec![big]);
        // 番号が飛びすぎている枠は、受け取らない（取っておく数に、上限がある）
        let (mut device, mut engine, _, _) = pair();
        let mut far = Vec::new();
        for _ in 0..MAX_PENDING + 2 {
            far = device.seal(b"x").unwrap().remove(0);
        }
        assert_eq!(engine.open(&far).unwrap_err(), ERR_CRYPTO);
    }

    #[test]
    fn connecting_to_the_wrong_engine_or_with_the_wrong_protocol_fails() {
        let engine = Keypair::generate().unwrap();
        let other = Keypair::generate().unwrap();
        let device = Keypair::generate().unwrap();
        // 端末が知っている公開鍵と、実際のエンジンの鍵が違う（なりすまし）：握手が通らない
        let (_, first) = Initiator::start(&device, &other.public).unwrap();
        assert_eq!(accept(&engine, &first).err().unwrap(), ERR_CRYPTO);
        // 種類の違う枠・こわれた枠・大きすぎる枠は、断る
        assert!(accept(&engine, &[FRAME_DATA, 1, 2, 3]).is_err());
        assert!(accept(&engine, &[]).is_err());
        assert!(accept(&engine, &vec![FRAME_INIT; MAX_FRAME + 1]).is_err());
        let (initiator, _) = Initiator::start(&device, &engine.public).unwrap();
        assert!(initiator.finish(&[FRAME_REPLY, 0, 0]).is_err());
    }

    #[test]
    fn keys_round_trip_as_text_and_never_show_the_private_part_in_logs() {
        let keys = Keypair::generate().unwrap();
        let restored = Keypair::from_text(&keys.to_text()).unwrap();
        assert_eq!((restored.private, restored.public), (keys.private, keys.public));
        assert_eq!(decode_key(&encode_key(&keys.public)).unwrap(), keys.public);
        assert_eq!(fingerprint(&keys.public).len(), 32);
        assert!(!format!("{keys:?}").contains(&URL_SAFE_NO_PAD.encode(keys.private)));
        assert!(Keypair::from_text("nonsense").is_err());
        assert!(decode_key("short").is_err());
    }
}

// ---- 鍵のファイル（サーバー版と、スマホ版が使う。デスクトップ版は、OS の安全な保存領域に置く） ----

/// 秘密のファイルを書く。Unix では、持ち主だけが読み書きできる権限にする
pub fn write_private(path: &std::path::Path, text: &str) -> Result<(), String> {
    use std::io::Write;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("storage: {e}"))?;
    }
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(path).map_err(|e| format!("storage: {e}"))?;
    file.write_all(text.as_bytes()).map_err(|e| format!("storage: {e}"))
}

/// 鍵の組のファイルを読む。無ければ、作って保存する
pub fn load_or_create_keypair(path: &std::path::Path) -> Result<Keypair, String> {
    if let Ok(text) = std::fs::read_to_string(path) {
        return Keypair::from_text(&text);
    }
    let keys = Keypair::generate()?;
    write_private(path, &keys.to_text())?;
    Ok(keys)
}

/// 推し量れない文字列（32バイトの乱数）のファイルを読む。無ければ、作って保存する（中継に名乗るときの合い言葉に使う）
pub fn load_or_create_secret(path: &std::path::Path) -> Result<String, String> {
    if let Ok(text) = std::fs::read_to_string(path) {
        if text.trim().len() >= 32 {
            return Ok(text.trim().to_string());
        }
    }
    let secret = random_secret()?;
    write_private(path, &secret)?;
    Ok(secret)
}

/// 推し量れない文字列（32バイトの乱数を、文字にしたもの）
pub fn random_secret() -> Result<String, String> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|_| "random_failed".to_string())?;
    Ok(URL_SAFE_NO_PAD.encode(bytes))
}

#[cfg(test)]
mod file_tests {
    use super::*;

    #[test]
    fn key_files_are_created_once_and_only_the_owner_can_read_them() {
        let dir = std::env::temp_dir().join(format!("maic-link-test-{}-keys", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let _cleanup = crate::RemoveOnDrop(dir.clone());
        let path = dir.join("engine.key");
        let first = load_or_create_keypair(&path).unwrap();
        let again = load_or_create_keypair(&path).unwrap();
        assert_eq!(first.public, again.public);
        let secret = load_or_create_secret(&dir.join("relay.secret")).unwrap();
        assert_eq!(secret, load_or_create_secret(&dir.join("relay.secret")).unwrap());
        assert!(secret.len() >= 43);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
        }
    }
}
