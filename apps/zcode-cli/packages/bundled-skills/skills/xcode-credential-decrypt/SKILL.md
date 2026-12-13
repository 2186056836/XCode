---
name: xcode-credential-decrypt
description: 解密 XCode 本地凭据文件（{dataBaseDir}/.xcode/v2/credentials.json），取出 zcodejwt、OAuth token、user_info 等明文。用于读取本机已登录账号的凭据以调用 Start Plan 模型或做账号排查。当用户提到「XCode 凭据」「zcodejwt」「解密 credentials.json」「提取 JWT」「Start Plan 凭据」时使用。
---

# XCode 凭据解密

从 **XCode** 的本地凭据存储读取明文凭据，**仅在本机使用，不外泄、不落盘到公共位置**。

## 0. 数据目录（先确认路径，再解密）

XCode 的数据根是 `{dataBaseDir}/.xcode`，凭据固定在其下的 `v2/credentials.json`：

```
dataBaseDir = 设置里自定义的 dataBaseDir（{home}/.xcode/v2/setting.json）
              > ZCODE_DATA_BASE_DIR > ZCODE_DESKTOP_HOME_DIR > HOME > USERPROFILE > homedir()
凭据文件     = {dataBaseDir}/.xcode/v2/credentials.json
```

`ZCODE_DATA_BASE_DIR` 指到 `.xcode` 的**父目录**，不是 `.xcode` 本身。常见路径：

| 场景 | 路径 |
|---|---|
| 安装版（默认） | `C:/Users/<用户>/.xcode/v2/credentials.json`（Windows）<br/>`~/.xcode/v2/credentials.json`（macOS/Linux） |

同目录的兄弟文件：

| 文件 | 含义 |
|---|---|
| `credential-secret` | 32–4096 字节的私有密钥（`env` 来源的默认位置） |
| `credential-source` | 内容为 `os\n` 时表示密钥来源已固定为系统钥匙串/凭据管理器 |
| `telemetry-state.json` | 设备身份（billing 接口的 `X-Device-Mid`） |

**只读 `.xcode`。** `~/.zcode` 是**原版 ZCode 应用**的数据目录，不是 XCode 的；两边的凭据文件与
keyring 条目都不同（原版用旧 service 名 `ZCode Credential Encryption`）。路径里出现 `.zcode` 段时，
先纠正到 `{dataBaseDir}/.xcode/v2/credentials.json` 再继续。

## 1. 加密方案（逆向自官方 `systemCredentialCipher.ts`）

```
值格式 v2:  enc:v2:<os|env>:<fingerprint24>:<b64url(iv)>.<b64url(tag)>.<b64url(ct)>
值格式 v1:  enc:v1:<b64url(iv)>.<b64url(tag)>.<b64url(ct)>
算法:       aes-256-gcm，key 32B，iv 12B，tag 16B
指纹:       fingerprint24 = sha256(key).hex.slice(0, 24)
```

**密钥来源**

| 来源 | 位置与规则 |
|---|---|
| `os`（Windows） | Credential Manager，`@napi-rs/keyring`<br/>service = **`XCode Credential Encryption`**（当前实现唯一使用的名字）<br/>account/target = `<sha256(realpath(credentials.json)).hex>.XCode Credential Encryption`<br/>注意：摘要的是**路径**（先 realpath 再 sha256），不是密钥指纹；不同数据根各有一把 |
| `os`（macOS） | Keychain，service/account 同上：`security find-generic-password -s "XCode Credential Encryption" -a "<路径hash>" -w` |
| `os`（Linux） | Secret Service（libsecret），service/account 同上：`secret-tool lookup service "XCode Credential Encryption" username "<路径hash>"` |
| `env` | `ZCODE_CREDENTIAL_SECRET`（原样使用，**不 trim**）/ `ZCODE_CREDENTIAL_SECRET_FILE` / 同级 `credential-secret` 文件；两个环境变量同时设置视为配置错误。key = `sha256(secret)` |
| `v1` 旧格式 | **不用 keyring**。依次试 `sha256(secret)`、`sha256(secret.trim())`、`sha256("zcode-credential-fallback:<platform>:<homedir>:<username>")`（去重；没有 secret 时只剩 fallback 一项） |

v2 的 `source` 段决定用哪把钥匙；`credential-source` 又可能把官方客户端固定到 `os`。手工读取时按
`source` 取对应钥匙即可；指纹对不上时先检查是否读错了数据根、或路径没 realpath（符号链接会让同一
物理文件派生出不同的路径 hash）。

**关键键名**（扁平 KV，值全部加密）

| Key | 含义 |
|---|---|
| `zcodejwttoken` | 当前激活账号的 zcode JWT |
| `zcodejwt:<provider>:<identity>` | 每账号独立镜像 |
| `oauth:zai:access_token` | OAuth 访问令牌（1h） |
| `oauth:zai:user_info` | 用户资料 JSON |
| `oauth:active_provider` | 当前 provider（如 `zai`） |
| `account-provider:...:api-key` | Coding Plan 业务 API Key |

## 2. 解密脚本（Python，Windows 系统钥匙串）

`cryptography` 包只用于 AES-GCM；系统钥匙串用 `ctypes` 直接读，不需要 Node 依赖。
脚本默认只打印长度/结构，按需在进程内使用明文。

```python
import base64, ctypes, ctypes.wintypes as wt, getpass, hashlib, json, os, re, sys
from pathlib import Path
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

SERVICE = "XCode Credential Encryption"

def _path(value: str) -> Path:
    # Git Bash 的 HOME 可能是 /c/Users/...；Windows 上转回盘符形式
    if sys.platform == "win32" and re.match(r"^/[A-Za-z]/", value):
        return Path(value[1].upper() + ":" + value[2:])
    return Path(value)

def data_base_dir() -> Path:
    for name in ("ZCODE_DATA_BASE_DIR", "ZCODE_DESKTOP_HOME_DIR", "HOME", "USERPROFILE"):
        value = (os.environ.get(name) or "").strip()
        if value:
            return _path(value)
    return Path.home()

def credentials_path() -> Path:
    base = data_base_dir()
    setting = base / ".xcode" / "v2" / "setting.json"
    if setting.is_file():
        try:
            custom = json.loads(setting.read_text(encoding="utf-8")).get("dataBaseDir")
            if isinstance(custom, str) and custom.strip():
                base = Path(custom.strip())
        except Exception:
            pass
    path = (base / ".xcode" / "v2" / "credentials.json").resolve()
    if ".zcode" in [part.lower() for part in path.parts]:
        raise RuntimeError(f"这是原版 ZCode 的数据目录，不是 XCode：{path}")
    return path

CRED = credentials_path()
PATH_HASH = hashlib.sha256(os.path.realpath(str(CRED)).encode()).hexdigest()

def _b64(s: str) -> bytes:
    return base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))

def _digest(value: str) -> bytes:
    return hashlib.sha256(value.encode()).digest()

def _open(sealed: str, key: bytes) -> str:
    iv_b, tag_b, ct_b = sealed.split(".")
    iv, tag, ct = _b64(iv_b), _b64(tag_b), _b64(ct_b)
    if len(iv) != 12 or len(tag) != 16:
        raise ValueError("密文 envelope 非法")
    return AESGCM(key).decrypt(iv, ct + tag, None).decode()

def _os_key() -> bytes | None:
    """Credential Manager 里按「路径 sha256」定位的 32 字节系统钥匙。"""
    adv = ctypes.WinDLL("advapi32", use_last_error=True)
    class CREDENTIAL(ctypes.Structure):
        _fields_ = [("Flags", wt.DWORD), ("Type", wt.DWORD), ("TargetName", wt.LPWSTR),
                    ("Comment", wt.LPWSTR), ("LastWritten", wt.FILETIME),
                    ("CredentialBlobSize", wt.DWORD),
                    ("CredentialBlob", ctypes.POINTER(ctypes.c_byte)),
                    ("Persist", wt.DWORD), ("AttributeCount", wt.DWORD),
                    ("Attributes", ctypes.c_void_p), ("TargetAlias", wt.LPWSTR),
                    ("UserName", wt.LPWSTR)]
    count = wt.DWORD(); items = ctypes.POINTER(ctypes.POINTER(CREDENTIAL))()
    if not adv.CredEnumerateW(None, 0, ctypes.byref(count), ctypes.byref(items)):
        raise RuntimeError(f"CredEnumerateW 失败：{ctypes.get_last_error()}")
    target = f"{PATH_HASH}.{SERVICE}"
    try:
        for index in range(count.value):
            item = items[index].contents
            name = item.TargetName or ""
            user = item.UserName or ""
            if not (name == target or user == PATH_HASH):
                continue
            raw = bytes(item.CredentialBlob[: item.CredentialBlobSize]) if item.CredentialBlobSize else b""
            encoded = raw.decode("utf-16-le").strip("\x00").strip()
            key = _b64(encoded)
            if len(key) == 32:
                return key
    finally:
        adv.CredFree(items)
    return None

def _env_secret() -> str | None:
    if os.environ.get("ZCODE_CREDENTIAL_SECRET") and os.environ.get("ZCODE_CREDENTIAL_SECRET_FILE"):
        raise RuntimeError("ZCODE_CREDENTIAL_SECRET 与 ZCODE_CREDENTIAL_SECRET_FILE 同时设置")
    value = os.environ.get("ZCODE_CREDENTIAL_SECRET")
    if value:
        return value
    path = Path(os.environ.get("ZCODE_CREDENTIAL_SECRET_FILE") or CRED.parent / "credential-secret")
    if path.is_file():
        value = path.read_text(encoding="utf-8")
        if 32 <= len(value.encode("utf-8")) <= 4096:
            return value
    return None

def _homedir() -> str:
    if sys.platform == "win32":
        return os.environ.get("USERPROFILE") or str(Path.home())
    return os.path.expanduser("~")

def _legacy_keys() -> list[bytes]:
    """v1 的三类历史密钥：原样 secret、trim 过的 secret、内置 fallback 字符串。"""
    try:
        username = getpass.getuser()
    except Exception:
        username = "unknown"
    fallback = f"zcode-credential-fallback:{sys.platform}:{_homedir()}:{username}"
    secret = os.environ.get("ZCODE_CREDENTIAL_SECRET")
    candidates = [secret or fallback, (secret.strip() if secret else fallback), fallback]
    return [_digest(value) for value in dict.fromkeys(candidates)]

def decrypt_value(value: str) -> str:
    if value.startswith("enc:v2:"):
        source, fingerprint, sealed = value[len("enc:v2:"):].split(":")
        if source == "os":
            key = _os_key()
        elif source == "env":
            secret = _env_secret()
            key = _digest(secret) if secret else None
        else:
            raise ValueError(f"未知密钥来源：{source}")
        if key is None:
            raise RuntimeError(f"找不到 {source} 密钥（数据根={CRED.parent.parent.parent}）")
        if hashlib.sha256(key).hexdigest()[:24] != fingerprint:
            raise RuntimeError("指纹不匹配：检查 realpath、数据根和密钥来源是否对应")
        return _open(sealed, key)
    if value.startswith("enc:v1:"):
        sealed = value[len("enc:v1:"):]
        for key in _legacy_keys():
            try:
                return _open(sealed, key)
            except Exception:
                continue
        raise RuntimeError("v1 密文无法用本机候选密钥解开")
    if value.startswith("enc:"):
        raise ValueError("未知密文前缀")
    return value  # 历史明文

def read_record() -> dict:
    if not CRED.is_file():
        raise FileNotFoundError(f"凭据文件不存在：{CRED}（检查数据根是否指到 .xcode 的父目录）")
    return json.loads(CRED.read_text(encoding="utf-8"))

def read_credential(name: str) -> str:
    record = read_record()
    if name not in record:
        raise KeyError(f"键不存在：{name}（账号未登录？）")
    return decrypt_value(record[name]).strip()

def load_zcode_jwt(account_ref: str | None = None) -> str:
    return read_credential(f"zcodejwt:{account_ref}" if account_ref else "zcodejwttoken")
```

macOS/Linux 上把 `_os_key()` 换成对应命令的输出（`security ... -w` / `secret-tool lookup ...`，
结果是 base64url 的 32 字节钥匙），其余流程一致。**校验时只打印 `len(jwt)`，不要输出明文。**

## 3. 设备身份（billing 接口必填）

```python
import json
# 与凭据同根：{dataBaseDir}/.xcode/v2/telemetry-state.json
state = json.loads((CRED.parent / "telemetry-state.json").read_text(encoding="utf-8"))
account_ref = "zai:<identity>"
device_mid = state.get("accounts", {}).get(account_ref, {}).get("deviceMid") or state.get("deviceMid")
```

## 排障清单

| 症状 | 原因 / 修法 |
|---|---|
| 解出来的是原版应用的账号 | 读了 `~/.zcode`。XCode 的凭据在 `{dataBaseDir}/.xcode/v2/credentials.json`；先改路径 |
| `找不到匹配密钥` | 看值的 `source` 段：`os` 查 `XCode Credential Encryption` 下 account=`sha256(realpath(credentials.json))` 的条目；`env` 需与写入时同一个 secret |
| 按凭据里的 `fingerprint24` 去 keyring 查 | ❌ 错。keyring 的 account 是**路径 sha256**；`fingerprint24` 只用来校验解出来的钥匙 |
| 自定义数据根解不开 | 路径 hash 取的是 realpath；符号链接或大小写差异都会让 account 对不上 |
| v1 密文解不开 | v1 与 keyring 无关：用 secret / secret.trim / fallback 字符串三种 sha256 候选逐个试 |
| 解密出来还是 `enc:...` | 多层嵌套，递归解（v1→v2 或 v2→v1 都可能） |
| 设置里改过数据目录 | `{home}/.xcode/v2/setting.json` 的 `dataBaseDir` 字段优先；它同样是 `.xcode` 的父目录 |

## 配套：用 JWT 调 Start Plan

拿到 `zcodejwttoken` 后，按官方客户端的方式调用：

```http
POST https://zcode.z.ai/api/v1/zcode-plan/anthropic/v1/messages
Authorization: Bearer <zcodejwt>          ← 普通 Authorization，不是 X-ZCode-Authorization
anthropic-version: 2023-06-01
content-type: application/json
User-Agent: ZCode/4.0.0 ai-sdk/anthropic/3.0.81
X-ZCode-App-Version: 4.0.0
X-ZCode-Agent: glm
X-Title: Z Code@electron
X-Platform: darwin-arm64
X-Os-Category: macos
X-Release-Channel: production
X-Client-Language: zh-CN
X-Client-Timezone: Asia/Shanghai
x-request-id / x-zcode-trace-id: UUID（每请求新）
x-zcode-session-type: main
x-zcode-query-source: main_turn
x-session-id / x-query-id: 会话稳定（可选）
```

body 要求（缺则 405/401）：

- `system` 必须是 3 块，每块带 `cache_control: {type:"ephemeral"}`，第三块以 `\n\n` 开头
- `model` 用官方名（`glm-5.3flash` → `GLM-5.3-Flash`）
- `metadata.user_id` = `{"device_id","account_uuid","session_id"}` JSON 字符串

额度查询：

```http
GET https://zcode.z.ai/api/v1/zcode-plan/billing/balance?app_version=4.0.0
Authorization: Bearer <zcodejwt>
X-Device-Mid: <deviceMid>     ← 必填，缺则 3001
<上述身份头>
```

## 安全约束

- 只在**本机**解密与使用，不打印完整 JWT（日志只留长度）
- 不把明文凭据写入项目文件或提交到仓库
- `~/.xcode/v2/credentials.json`、同级 `credential-secret` 与对应 keyring 条目属于用户本机资产，只读不改
- `~/.zcode` 属于原版 ZCode 应用，本技能只读 `.xcode`；用户明确要查原版数据时，先确认目标应用再操作
