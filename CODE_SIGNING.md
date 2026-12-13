# Code signing policy

Free code signing provided by [SignPath.io](https://signpath.io), certificate by [SignPath Foundation](https://signpath.org).

## Team roles

EchoClip is maintained by a single person. The same account holds every role below.

| Role | Who | Responsibility |
| --- | --- | --- |
| Authors | [heshoom](https://github.com/heshoom) | May push changes to this repository |
| Reviewers | [heshoom](https://github.com/heshoom) | Reviews pull requests from others before they are merged |
| Approvers | [heshoom](https://github.com/heshoom) | Approves each SignPath signing request for a release |

Multi-factor authentication is required for GitHub and for SignPath.io.

## What is signed

Release builds are produced by the GitHub Actions workflow [`.github/workflows/release.yml`](.github/workflows/release.yml) on GitHub-hosted runners, from the source in this repository. The workflow submits the Windows installer to SignPath. Only artifacts from that automated build are signed.

Unsigned upstream binaries that ship inside the installer (for example FFmpeg) are not signed with the EchoClip certificate; they keep their own licenses and are listed in the [README](README.md#license).

## Privacy policy

This program will not transfer any information to other networked systems unless specifically requested by the user or the person installing or operating it.

Details that matter in practice:

- **Clipping and playback** stay on the PC. Audio is never uploaded.
- **Captions** run on the PC. The first time captions are created, EchoClip downloads a speech model from Hugging Face; after that, captions work offline. Clip audio itself is not sent anywhere.
- **No analytics or telemetry** are collected by EchoClip.
