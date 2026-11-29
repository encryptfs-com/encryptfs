# How to password protect my private files without special software

Use encryptfs to protect a file with a password in your web browser. You do not need to install an app or create an account.

Encryptfs creates a separate encrypted copy with the `.efs` extension. This copy is called a vault. The app processes your files on your device.

![The original file and password go into encryptfs in your browser. Encryptfs makes a separate .efs vault. The original file stays where it was.](/guides/diagrams/password-protect.svg)

## 1. Encrypt the file

1. [Open encryptfs](/).
2. Select **Encrypt**.
3. Select **Browse files**. If the workspace already has files, select **Add files**.
4. Choose the file you want to protect.
5. Check that its checkbox is selected.
6. Enter a long password in **Password**.
7. Enter the same password in **Confirm password**.
8. Select **Encrypt selected**.

Encryptfs puts all selected files in one vault. If you select two or more files, you can change the **Vault filename** before encryption.

Use a password you do not use elsewhere. Store it in a password manager. Encryptfs cannot recover a lost password.

## 2. Save the vault

1. Find your output under **Save encrypted files**.
2. Check the original filename beside the encrypted output.
3. Keep the generated name or enter a new name.
4. Select **Save .efs file**.
5. Check that the vault appears in your browser downloads.

Use a name that gives no details about the contents if the name itself is private. You can copy the vault to a backup drive or upload it to cloud storage.

## 3. Check that you can open the vault

1. Add the saved `.efs` file to encryptfs.
2. Open **Decrypt** if it is closed.
3. Enter the vault password.
4. Select **Decrypt**.
5. Choose the file in **Decrypted vaults**.
6. Check the preview or download the file to check its contents.

Large supported videos play on demand in the viewer. Playback checks only the parts the player reads.


## What this protects

The vault protects the contents and original filename inside it. People who can see the vault can still see its external name and size.

The original file stays where it was. Other readable copies, such as email attachments and cloud backups, also stay readable.

Keep a separate backup. Check the vault before you remove any originals. Read [how the .efs format works](/efs/) for more information about its limits.
