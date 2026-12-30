//! Makes the release keys and signs gateway releases. A binary of the gateway's own crate, so what
//! it signs went through the very check a gateway does. Private keys come on stdin only: arguments
//! and the environment are visible to other processes.

use std::fs::{self, DirBuilder, OpenOptions};
use std::io::{self, Read as _, Write as _};
use std::os::unix::fs::{DirBuilderExt as _, OpenOptionsExt as _};
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::time::{SystemTime, UNIX_EPOCH};

use base64::Engine as _;
use base64::prelude::BASE64_STANDARD;
use f10_gateway::update::release::{
    CONTEXT, MANIFEST_FILE, PRODUCT, Release, SIGNATURE_FILE, TrustRoot, verify_for,
};
use f10_rtc_crypto::composite::SigningKey;
use serde_json::json;

const USAGE: &str = "\
f10-release-sign keygen --out NEW_DIR NAME...
    Writes NAME.key (private, base64) for each name, and release-keys.txt with the public keys.
f10-release-sign check --keys FILE < NAME.key
    Prints which of the public keys in FILE the private key belongs to.
f10-release-sign sign --keys FILE --version V --seq N [--after N] --file TARGET:SHA256:SIZE...
        --out DIR < NAME.key
    Writes gateway-release.json and gateway-release.json.sig. N is the release commit's time in Unix
    seconds; --after is that of the last published release, which this one must not be older than.
f10-release-sign verify --keys FILE --dir DIR --version V --seq N --file TARGET:SHA256:SIZE...
    Checks that the two files in DIR are signed and say exactly this.";

/// A commit time further ahead would refuse every later release.
const MAX_AHEAD: u64 = 24 * 60 * 60;
const KEYS_FILE: &str = "release-keys.txt";
const KEYS_HEADER: &str = "\
# The keys a gateway release may be signed by, one per line: a name, then the public key in base64
# (`nix run ./nix#f10-release-sign -- keygen` writes these lines). Without a key the gateway
# refuses every update.
";

type Result<T> = std::result::Result<T, String>;

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match run(&args) {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("f10-release-sign: {error}");
            ExitCode::FAILURE
        }
    }
}

fn run(args: &[String]) -> Result<()> {
    let (command, rest) = args.split_first().ok_or(USAGE)?;
    let args = Args::parse(rest)?;
    match command.as_str() {
        "keygen" => keygen(&args.path("--out")?, &args.names),
        "check" => {
            println!("{}", public_name(&read_key()?, &args.read("--keys")?)?);
            Ok(())
        }
        "sign" => sign(&args),
        "verify" => {
            let dir = args.path("--dir")?;
            let read = |name| fs::read(dir.join(name)).map_err(|e| format!("{name}: {e}"));
            check_release(&args, &read(MANIFEST_FILE)?, &read(SIGNATURE_FILE)?)?;
            println!("signed: {} {}", args.one("--version")?, args.one("--seq")?);
            Ok(())
        }
        _ => Err(USAGE.into()),
    }
}

struct Args {
    options: Vec<(String, String)>,
    names: Vec<String>,
}

impl Args {
    fn parse(args: &[String]) -> Result<Self> {
        let mut parsed = Self {
            options: Vec::new(),
            names: Vec::new(),
        };
        let mut args = args.iter();
        while let Some(arg) = args.next() {
            if arg.starts_with('-') {
                let value = args.next().ok_or(USAGE)?;
                parsed.options.push((arg.clone(), value.clone()));
            } else {
                parsed.names.push(arg.clone());
            }
        }
        Ok(parsed)
    }

    fn all(&self, name: &str) -> impl Iterator<Item = &str> {
        self.options
            .iter()
            .filter_map(move |(option, value)| (option == name).then_some(value.as_str()))
    }

    fn one(&self, name: &str) -> Result<&str> {
        let mut values = self.all(name);
        match (values.next(), values.next()) {
            (Some(value), None) => Ok(value),
            _ => Err(format!("{name} is needed once\n\n{USAGE}")),
        }
    }

    fn path(&self, name: &str) -> Result<PathBuf> {
        self.one(name).map(PathBuf::from)
    }

    fn read(&self, name: &str) -> Result<String> {
        let path = self.path(name)?;
        fs::read_to_string(&path).map_err(|error| format!("{}: {error}", path.display()))
    }

    fn seq(&self, name: &str) -> Result<u64> {
        self.one(name)?
            .parse()
            .map_err(|_| format!("{name}: not a time in seconds"))
    }

    /// (target, sha256, size)
    fn files(&self) -> Result<Vec<(&str, &str, usize)>> {
        let files: Vec<_> = self
            .all("--file")
            .map(|file| match *file.split(':').collect::<Vec<_>>() {
                [target, sha256, size] => size.parse().ok().map(|size| (target, sha256, size)),
                _ => None,
            })
            .collect::<Option<_>>()
            .ok_or("--file: not TARGET:SHA256:SIZE")?;
        if files.is_empty() {
            return Err("no --file".into());
        }
        Ok(files)
    }
}

fn read_key() -> Result<SigningKey> {
    let mut text = String::new();
    io::stdin()
        .take(4096)
        .read_to_string(&mut text)
        .map_err(|error| format!("stdin: {error}"))?;
    BASE64_STANDARD
        .decode(text.trim())
        .ok()
        .and_then(|key| SigningKey::from_private_key(&key).ok())
        .ok_or_else(|| "stdin holds no release key".into())
}

fn public_name(key: &SigningKey, keys: &str) -> Result<String> {
    let line_end = format!(" {}", BASE64_STANDARD.encode(key.public_key()));
    keys.lines()
        .filter(|line| !line.starts_with('#'))
        .find_map(|line| line.strip_suffix(&line_end))
        .map(str::to_owned)
        .ok_or_else(|| "this private key belongs to none of the public keys".into())
}

fn keygen(out: &Path, names: &[String]) -> Result<()> {
    let plain = |name: &String| {
        !name.is_empty()
            && name
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
    };
    if names.is_empty() || !names.iter().all(plain) {
        return Err("name each key in a-z, 0-9 and -".into());
    }
    DirBuilder::new()
        .mode(0o700)
        .create(out)
        .map_err(|error| format!("{}: {error}", out.display()))?;
    let mut keys = KEYS_HEADER.to_owned();
    for name in names {
        let private = SigningKey::generate().map_err(|_| "no key could be made")?;
        write_new(
            &out.join(format!("{name}.key")),
            0o600,
            BASE64_STANDARD.encode(&*private).as_bytes(),
        )?;
        let public = SigningKey::from_private_key(&private).map_err(|_| "a key does not load")?;
        keys += &format!("{name} {}\n", BASE64_STANDARD.encode(public.public_key()));
    }
    write_new(&out.join(KEYS_FILE), 0o644, keys.as_bytes())?;
    println!("wrote {} and the private keys beside it", KEYS_FILE);
    Ok(())
}

fn sign(args: &Args) -> Result<()> {
    let (version, seq) = (args.one("--version")?, args.seq("--seq")?);
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|error| error.to_string())?
        .as_secs();
    if seq > now + MAX_AHEAD {
        return Err(format!("--seq {seq} is in the future"));
    }
    if args.all("--after").next().is_some() && seq < args.seq("--after")? {
        return Err(format!("--seq {seq} is older than the last release"));
    }
    let files: Vec<_> = args
        .files()?
        .into_iter()
        .map(|(target, sha256, size)| json!({"target": target, "sha256": sha256, "size": size}))
        .collect();
    let manifest = json!({
        "v": 1, "product": PRODUCT, "version": version, "seq": seq, "files": files,
    })
    .to_string();
    let key = read_key()?;
    let name = public_name(&key, &args.read("--keys")?)?;
    let signature = key
        .sign(manifest.as_bytes(), CONTEXT)
        .map_err(|_| "could not sign")?;
    check_release(args, manifest.as_bytes(), &signature)?;
    let out = args.path("--out")?;
    write_new(&out.join(MANIFEST_FILE), 0o644, manifest.as_bytes())?;
    write_new(&out.join(SIGNATURE_FILE), 0o644, &signature)?;
    println!("signed {version} with {name}");
    Ok(())
}

/// As each target's gateway will see it.
fn check_release(args: &Args, manifest: &[u8], signature: &[u8]) -> Result<()> {
    let keys = TrustRoot::parse(&args.read("--keys")?).ok_or("--keys: not a list of keys")?;
    for (target, sha256, size) in args.files()? {
        let expected = Release {
            version: args.one("--version")?.to_owned(),
            seq: args.seq("--seq")?,
            sha256: sha256.to_owned(),
            size,
        };
        match verify_for(target, &keys, manifest, signature) {
            Ok(release) if release == expected => {}
            Ok(release) => return Err(format!("{target}: signed is {release:?}")),
            Err(refusal) => return Err(format!("{target}: a gateway refuses it: {refusal}")),
        }
    }
    Ok(())
}

fn write_new(path: &Path, mode: u32, bytes: &[u8]) -> Result<()> {
    OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(mode)
        .open(path)
        .and_then(|mut file| file.write_all(bytes).and_then(|()| file.sync_all()))
        .map_err(|error| format!("{}: {error}", path.display()))
}
