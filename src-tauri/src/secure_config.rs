
use argon2::{Algorithm, Argon2, Params, Version};
use base64::{engine::general_purpose::STANDARD, Engine};
use chacha20poly1305::{
    aead::{Aead, KeyInit},
    XChaCha20Poly1305, XNonce,
};
use rand::{rngs::OsRng, RngCore};
use serde::{Deserialize, Serialize};

const MAX_CONFIG_SIZE: usize = 1024 * 1024;
const SALT_SIZE: usize = 16;
const NONCE_SIZE: usize = 24;
const KEY_SIZE: usize = 32;

#[derive(Serialize, Deserialize)]
struct Envelope {
    format: String,
    version: u8,
    salt: String,
    nonce: String,
    ciphertext: String,
}

fn derive_key(password: &str, salt: &[u8]) -> Result<[u8; KEY_SIZE], String> {
    if password.len() < 8 {
        return Err("Password must be at least 8 characters".into());
    }

    let params = Params::new(19 * 1024, 2, 1, Some(KEY_SIZE))
        .map_err(|_| "Invalid KDF parameters")?;

    let argon = Argon2::new(
        Algorithm::Argon2id,
        Version::V0x13,
        params,
    );

    let mut key = [0u8; KEY_SIZE];

    argon
        .hash_password_into(password.as_bytes(), salt, &mut key)
        .map_err(|_| "Key derivation failed")?;

    Ok(key)
}

pub fn encrypt_config(
    plaintext: String,
    password: String,
) -> Result<String, String> {
    if plaintext.is_empty() || plaintext.len() > MAX_CONFIG_SIZE {
        return Err("Invalid config size".into());
    }

    let mut salt = [0u8; SALT_SIZE];
    let mut nonce = [0u8; NONCE_SIZE];

    OsRng.fill_bytes(&mut salt);
    OsRng.fill_bytes(&mut nonce);

    let key = derive_key(&password, &salt)?;

    let cipher = XChaCha20Poly1305::new_from_slice(&key)
        .map_err(|_| "Cipher initialization failed")?;

    let encrypted = cipher
        .encrypt(XNonce::from_slice(&nonce), plaintext.as_bytes())
        .map_err(|_| "Encryption failed")?;

    let envelope = Envelope {
        format: "MIFTAH".into(),
        version: 1,
        salt: STANDARD.encode(salt),
        nonce: STANDARD.encode(nonce),
        ciphertext: STANDARD.encode(encrypted),
    };

    serde_json::to_string(&envelope)
        .map_err(|_| "Envelope serialization failed".into())
}

pub fn decrypt_config(
    envelope_text: String,
    password: String,
) -> Result<String, String> {
    if envelope_text.len() > MAX_CONFIG_SIZE * 2 {
        return Err("Encrypted config is too large".into());
    }

    let envelope: Envelope = serde_json::from_str(&envelope_text)
        .map_err(|_| "Invalid Miftah file")?;

    if envelope.format != "MIFTAH" || envelope.version != 1 {
        return Err("Unsupported Miftah format".into());
    }

    let salt = STANDARD.decode(envelope.salt)
        .map_err(|_| "Invalid salt")?;

    let nonce = STANDARD.decode(envelope.nonce)
        .map_err(|_| "Invalid nonce")?;

    let ciphertext = STANDARD.decode(envelope.ciphertext)
        .map_err(|_| "Invalid ciphertext")?;

    if salt.len() != SALT_SIZE || nonce.len() != NONCE_SIZE {
        return Err("Invalid encryption parameters".into());
    }

    if ciphertext.len() > MAX_CONFIG_SIZE + 32 {
        return Err("Encrypted config is too large".into());
    }

    let key = derive_key(&password, &salt)?;

    let cipher = XChaCha20Poly1305::new_from_slice(&key)
        .map_err(|_| "Cipher initialization failed")?;

    let plaintext = cipher
        .decrypt(XNonce::from_slice(&nonce), ciphertext.as_ref())
        .map_err(|_| "Wrong password or damaged file")?;

    String::from_utf8(plaintext)
        .map_err(|_| "Config is not valid UTF-8".into())
}
