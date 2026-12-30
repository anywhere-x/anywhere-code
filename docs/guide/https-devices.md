# HTTPS devices

English | [中文](https-devices.zh.md)

A device provides the working directory and the runtime environment. Anywhere stores the device catalog and the long-term identity, connects directly to HTTPS with the matching `@anywhere-x/*` SDK, and handles file browsing and interactive terminals. When the engine executes a task it connects to the device from its own network location. Anywhere's "Test connection" probes with the selected engine and confirms whether that engine can reach the device. The connection information of an existing device can be copied to another Anywhere installation.

## Installing the Runtime

Click "Add device" in the device settings and choose "Install over SSH". Fill in the SSH host and username, verify the host fingerprint and enter the password. Anywhere installs the Runtime, generates credentials and saves the SSH management record. The service can be started from the device card. The default SSH port is `22`, the default HTTPS port is `9443`, and the default data root is `~/.anywhere-code/device-ws`. These values can be changed under "Advanced settings".

Anywhere creates or uses the data root with the existing permissions of the SSH account. Access to the data root is managed by the Linux server. The program, installation state, certificate and private key are stored under the data root's `.anywhere-device-runtime/`. Anywhere uses `0700` for the private installation directory it creates and `0600` for the private key. Ordinary installation and startup use a login-capable Linux x64 non-root account, glibc 2.28 or later, OpenSSL and common Linux tools. The installer uses a Linux Runtime archive whose protocol version pairs with the one this build declares (`protocol_version` and `local_ipc_version`).

After installation, the Rust Device stays stopped, waiting to be started explicitly from the device card. Choose an idle HTTPS port that both the product and the engine can reach. If the installation directory, device identity or port conflicts, Anywhere refuses the installation and keeps the existing files. Old device records offer no in-place conversion or automatic reinstallation.

## Starting, stopping and updating

The device card shows the HTTPS probe status. "Start" uses the SSH address and host fingerprint saved at installation. After login, the product and the engine each verify the device identity and credentials over HTTPS, confirming that what they reached is the instance started this time. The product also reads the configured data directory and confirms it can be used. When the SSH host fingerprint changes, management requests are rejected before password authentication.

"Stop Runtime" ends the current instance and affects the terminals and tasks using it. "Update Runtime" verifies and replaces the package over SSH, carrying over the device identity, installation location and credentials. A running device restarts and is verified over HTTPS; an offline update keeps the stopped state. "Disable in Anywhere" only affects Anywhere's use of the device.

A Runtime installed before Runtimes were paired by protocol version is updated in place like any other. Its device record carries no protocol version; that absence is why the Runtime reports an incompatible protocol, and the update writes the version of the new package. Whether a Runtime needs the update is decided by the protocol version alone: the device card shows the version the device reports, and names the one this build requires beside it when they differ. Which package build is on the device is not compared with anything, so rebuilding or repackaging the same protocol never shows as an update.

The update is an installation over the existing one and does not depend on what was there before. A device record from an older product, one whose previous package is gone from the device, and one whose package details cannot be read are all updated the same way; there is no recovery step and no backup to keep. When the update fails, nothing is left running and the device already points at the new package: resolve the reported cause (most often the HTTPS port being in use) and run "Update Runtime" again. Only when Anywhere reports that the installation record names no install location can the Runtime not be managed where it is, and checking the SSH connection or the password will not change that. Choose "Uninstall Runtime" in the card menu and install the device again; when that item is not offered, choose "Delete device" and install it again. Neither removes the data on the device.

Devices installed through the product are started by a manual management entry point and register no systemd service or boot-time autostart. File primitives and approved unsandboxed commands use the permissions of the device process's current Linux account. When account-level isolation is required, use a dedicated Linux account. For native Linux acceptance, see the [verification notes](../reference/verification.md#https-device-installation-and-verification).

## Certificates and tokens

At installation, Anywhere generates a random access token and hands it to the device through the verified SSH session. The device generates a dedicated CA and issues a server certificate carrying the actual DNS name or IP. The private key stays on the device, and the installation receipt returns the CA public certificate. The product seals the token for storage and seals it again when passing it to an authorized engine. The engine verifies the certificate chain, validity period and address, and refuses the connection if verification fails.

## Adding the same device in another Anywhere installation

Choose "Copy connection information" from the "More actions" menu on the device card. In the other Anywhere installation, open "Add device" and click "Paste configuration" in the upper-right corner. Paste the JSON into the editor that pops up and click "Confirm". Anywhere switches to the corresponding device type and fills in the form. You can review or modify the form, then click "Add device" at the bottom. Anywhere verifies the device identity, the protocol and read access to the data root directory before saving. The connection information contains the device access token; share it only through a trusted channel.

- An HTTPS device uses an HTTPS address and token reachable by the engine. A Runtime installed over SSH takes the direct HTTPS path.
- A WebSocket device is reached through the engine that registered it. The receiving side needs to add an engine with the same address and product. When `local_device` is enabled on a remote connection of this machine and is actually ready, it can be copied by that connection. The local reverse Runtime must stay connected. For the difference between authorization and the observation stream, see the "session-scoped engine design".

## Manually adding an existing Runtime

Open "Add device", select the "HTTP(S) device" tab, and fill in `https://device-address:port`, the data directory and the access token. When using a certificate already trusted by the system, "CA certificate" can be left empty. When using a self-built CA, paste the public PEM of the CA that issued the device certificate. When issuing a certificate for an IP address use `IP:…` in the SAN; for a domain name use `DNS:…`. The server certificate and the corresponding private key are installed on the device side. The following example generates a dedicated CA and one leaf certificate for `device.example.net`. Replace the example address with the address the engine actually reaches.

```sh
umask 077
openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:prime256v1 -pkeyopt ec_param_enc:named_curve -out device-ca.key
openssl req -new -x509 -sha256 -key device-ca.key -days 3650 \
  -subj '/CN=Anywhere Device CA' -addext 'basicConstraints=critical,CA:TRUE' \
  -addext 'keyUsage=critical,keyCertSign,cRLSign' -out device-ca.pem
openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:prime256v1 -out device.key
openssl req -new -key device.key -subj '/CN=device.example.net' -out device.csr
printf '%s\n' 'subjectAltName=DNS:device.example.net' 'basicConstraints=critical,CA:FALSE' \
  'keyUsage=critical,digitalSignature' 'extendedKeyUsage=serverAuth' > device-cert.ext
openssl x509 -req -sha256 -in device.csr -CA device-ca.pem -CAkey device-ca.key \
  -CAcreateserial -days 90 -extfile device-cert.ext -out device.pem
```

When deploying the Rust Device standalone, specify the device certificate and private key through `--tls-cert-file` and `--tls-key-file` of `anywhere-device http`, and specify the access-token SHA-256 file readable only by the running account with `--credential-sha256-file`. The file contains the hexadecimal digest. Provide the runtime configuration through `--run-profile-file` as needed. After `device-ca.pem` is entered into Anywhere, you can run "Test connection" with the selected engine. Manually issued certificates are renewed by the deployer, who then restarts the Device to load the new certificate.

## Troubleshooting installation or startup failures

Use the Linux account from the installation to check the ownership and permissions of the data root and its `.anywhere-device-runtime/` directory. If a port-in-use error is reported, use `ss -ltnp` to check the current listener against the device configuration. Status files and backups may contain tokens and private keys; keep only the necessary paths, ports and error codes in troubleshooting records.

When an update fails, read the reported cause, resolve it and run "Update Runtime" again; the update keeps no backup and needs no recovery step. Deleting the device record in Anywhere only removes that catalog entry of the product. When an instance needs to be ended, run "Stop Runtime" from the device card first.
