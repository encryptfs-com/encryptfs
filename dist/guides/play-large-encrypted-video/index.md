# How to play a large encrypted video without saving a decrypted copy

Use on-demand preview to play a video from an .efs vault. The vault is an encrypted file that contains one or more original files.

## Open the video

1. [Open encryptfs](/).
2. Select **Add files**.
3. Choose the .efs vault.
4. Open the **Decrypt** tab if it is closed.
5. Enter the vault password.
6. Select **Decrypt**.
7. Select the video in **Decrypted vaults**.

When you select **Decrypt**, Encryptfs reads the file list. It decrypts the video as the player requests it.

## Play the video

1. Select the play control in the preview. On mobile, the video plays in the preview. Use the player’s fullscreen control to expand it.
2. To move to a different point in the video, use the playback bar.
3. To stop playback and release the preview, select **Clear preview**. Selecting another file also releases the video preview.

![The player requests part of the video. Encryptfs decrypts that part from the vault and sends the bytes to the player.](/guides/diagrams/video-preview.svg)

The player requests a byte range. A byte range is a part of the file at a specified position.

Encryptfs checks the integrity of each encrypted chunk that contains the requested bytes. It then sends the requested bytes to the player.

The app does not create a complete decrypted video file during playback. It processes the vault in your browser.

## If the video does not play

On-demand preview is available for MOV, MP4, and WebM files. Your browser must also support the codec that the video uses.

A codec is the method that encodes and decodes the video. Two files with the same extension can use different codecs.

If playback fails, check the message in the preview. If the browser cannot decode the video, try a browser that supports its codec.

To make a vault from your own videos, see [how to encrypt photos and videos before upload](/guides/encrypt-photos-videos-google-drive-icloud/).
