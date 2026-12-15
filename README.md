# Download Sorter

Download Sorter watches your downloads folder and files each new download into a tidy folder for you. Every move can be undone, nothing is ever deleted, and by default nothing about your files leaves your computer.

It runs on macOS, Windows and Linux.

![The main window: recently filed files, each with a folder menu, Show and Undo](docs/main.png)

## Contents

- [Download](#download)
- [Install](#install)
- [First run](#first-run)
- [Everyday use](#everyday-use)
- [How it decides where a file goes](#how-it-decides-where-a-file-goes)
- [Settings](#settings)
- [The optional AI helper](#the-optional-ai-helper)
- [Privacy](#privacy)
- [Questions](#questions)
- [Uninstall](#uninstall)
- [Build it yourself](#build-it-yourself)
- [Known limits](#known-limits)

## Download

Get the latest version from the [Releases page](https://github.com/brian-stockwell/download-sorter/releases/latest) and pick the file for your computer:

| Your computer | File to download |
|---|---|
| Mac with Apple chip (M1 or newer) | `Download.Sorter-<version>-arm64.dmg` |
| Mac with Intel chip | `Download.Sorter-<version>.dmg` |
| Windows 10 or 11 | `Download.Sorter.Setup.<version>.exe` |
| Linux (most PCs) | `Download.Sorter-<version>.AppImage` |
| Linux on ARM (Raspberry Pi, Asahi) | `Download.Sorter-<version>-arm64.AppImage` |

Not sure which Mac you have? Apple menu, About This Mac. "Chip: Apple M..." means Apple chip; "Processor: Intel" means Intel.

## Install

The installers are not code-signed yet, so your computer will warn you the first time. That warning means "this developer has not paid for a certificate", not that something was found. The steps below get past it. If you would rather not, you can [build it yourself](#build-it-yourself) from the source in this repository.

### macOS

1. Open the `.dmg` and drag **Download Sorter** into **Applications**.
2. Open it from Applications. macOS will say it cannot verify the app.
3. Open **System Settings, Privacy & Security**, scroll down, and click **Open Anyway** next to Download Sorter. (On older macOS: right-click the app and choose **Open**.)
4. When macOS asks whether Download Sorter may access your Downloads folder, click **Allow**. It cannot sort without that.

### Windows

1. Run `Download.Sorter.Setup.<version>.exe`.
2. If Windows shows "Windows protected your PC", click **More info**, then **Run anyway**.
3. The app installs for your user account only and opens when it is done.

If Windows 11 **Smart App Control** is switched on, it blocks unsigned apps with no way to allow one. In that case build from source, or wait for a signed release.

### Linux

1. Make the file runnable: right-click it, Properties, Permissions, tick "Allow executing as program". Or in a terminal: `chmod +x Download.Sorter-<version>.AppImage`.
2. Double-click it.
3. Keep the AppImage somewhere other than your Downloads folder (for example `~/Applications`), since that is the folder it tidies. It will not move itself, but it is easier to find there.

On desktops with no tray area (stock GNOME, Fedora) there is no tray icon. The app keeps running after you close the window; open it again from your apps to get the window back, and quit it from Settings.

## First run

![The setup screen](docs/setup.png)

Setup asks four things, and you can change all of them later:

1. **Which folder to watch.** Your normal downloads folder is filled in already.
2. **Where sorted files go.** A new folder called `Sorted` in your home folder, unless you pick another.
3. **How detailed the folders should be.**
   - *Simple*: a handful of broad folders (Documents, Pictures, Video and Audio, Apps and Installers, Archives).
   - *Standard*: broad folders plus a few topic folders for documents (Finance, School, Work, Career).
   - *Detailed*: many specific folders nested inside the broad ones.
4. **How long to wait before filing a new download.** Ten minutes by default, so a file is still where your browser put it while you open it or attach it to an email.

Click **Start sorting**. Files that were already in your downloads folder are left alone until you choose to sort them.

## Everyday use

You do not need to do anything. Download files as usual; after the wait, each one is filed and a notification tells you where it went.

Open the window to see what was filed. On a Mac the app lives in the menu bar at the top of the screen (a small down-arrow icon) and has no Dock icon; on Windows and Linux it is in the system tray.

- **Show** opens the file's new location.
- **Undo** puts the file back in your downloads folder and leaves it there for good.
- **The folder name is a menu.** If a file landed in the wrong folder, pick the right one. The file moves, and the app learns from it.
- **Search** finds any file it ever filed, by name or folder.
- **Pause** stops sorting for an hour, until tomorrow morning, or until you resume.

### Sorting files that were already there

![Reviewing older files before sorting them](docs/older-files.png)

The banner "older files have been left alone" opens a preview of exactly where each file would go. Untick anything you want left in place, then sort. One click undoes the whole batch afterwards.

### Files it leaves alone

Downloads still in progress, files you have open in Word, Excel, PowerPoint or LibreOffice, folders, shortcuts, and anything you add to "Never move files named" in Settings.

## How it decides where a file goes

In this order:

1. **Your folder rules.** A folder can claim files by type (every `.png` goes to Pictures) or by words in the file name or the website it came from (anything with "invoice" in its name goes to Finance). Words match whole words only, so "tax" does not match "syntax".
2. **On-device learning.** When you correct a folder, the app learns what that kind of document looks like from its contents, and starts recognising similar ones. This happens entirely on your computer. It stays quiet until it has seen documents in at least two folders, so it never dumps everything into one.
3. **The optional AI helper**, only if you turned it on. See below.
4. **Otherwise** the file goes to the folder for its type, marked "not sure" if it is a document, so you can pick a folder and teach it.

## Settings

![Settings](docs/settings.png)

- **Folders.** Add, remove, rename and reorder folders; edit the words and file types each one claims. Use `/` in a name to nest (`Documents/Finance`). Or start over from Simple, Standard or Detailed.
- **Dated folders.** Optionally add a year or month folder inside each folder (`Finance/2026`).
- **When to file.** From "as soon as it finishes" up to three days.
- **Never move.** Names to leave alone, with `*` as a wildcard: `*.torrent`, `keep-*`.
- **Leave unrecognised types in Downloads** instead of moving them to "Other files".
- **Notifications.** On or off, and whether to show file names (turn that off on a shared computer).
- **Learning.** Turn it off, choose how readily it guesses, or make it forget everything it learned.
- **Start at login.**
- **Put everything back.** Moves every file it ever filed back to where it was downloaded.

![More settings](docs/settings-behavior.png)

## The optional AI helper

Off by default. If you turn it on, documents that your rules and the on-device learner cannot place are sent to Anthropic's Claude, which picks one of your folders.

- It uses **your own Anthropic API key**, which you get from [console.anthropic.com](https://console.anthropic.com). You pay Anthropic directly for what you use; this app has no server and no account.
- **By default only the file name and the website it came from are sent**, with digits and email addresses removed from the name.
- You can choose to also send the first 500 characters of the document for better accuracy. Digits and email addresses are removed first; names and other words are sent as written.
- Pictures, videos, installers, archives and anything a rule already handles are never sent.
- The key is encrypted by your operating system's keychain and is never shown again after you save it.
- Whatever Claude replies, the app only accepts an exact match to one of your folders.

## Privacy

- With the AI helper off, the app makes no network requests about your files. There is no telemetry and no update check.
- What the learner knows is stored as scrambled codes, not readable words, in the app's data folder on your computer.
- The history of moves is stored on your computer only.
- These behaviours are enforced by automated tests in [`test/privacy-ai.test.mjs`](test/privacy-ai.test.mjs), which run against a stand-in for Anthropic's service that records everything it is sent.

## Questions

**A file I needed is gone from Downloads.** Open the window, search for it, and click Show or Undo.

**It filed something before I was done with it.** Raise "When to file a new download" in Settings.

**It keeps putting a kind of file in the wrong folder.** Correct it two or three times with the folder menu so it learns, or add a word to the right folder in Settings.

**Nothing is being sorted on my Mac.** The window will say it cannot see your downloads folder. Click the button it shows and allow access under Files and Folders.

**Does it delete anything?** No. It only moves files, never overwrites one that is already there (a second file with the same name gets " (2)"), and keeps a history so every move can be undone.

**Where is my data?** macOS: `~/Library/Application Support/Download Sorter`. Windows: `%APPDATA%\Download Sorter`. Linux: `~/.config/Download Sorter`.

## Uninstall

Removing the app never deletes your files; everything it filed stays in your sorted folder.

1. If you want things back the way they were, open Settings and use **Put everything back** first.
2. Turn off **Start when I log in**.
3. Quit from Settings, then delete the app (macOS: drag it out of Applications; Windows: Settings, Apps; Linux: delete the AppImage).
4. Optionally delete the data folder listed above.

## Build it yourself

You need [Node.js](https://nodejs.org) 22 or newer.

    git clone https://github.com/brian-stockwell/download-sorter.git
    cd download-sorter
    npm install
    npm test            # the automated tests
    npm start           # run the app from source
    npm run dist:mac    # or dist:win, dist:linux; installers land in release/

Layout: `src/engine.mjs` (sorting, undo, history), `src/config.mjs` (settings and presets), `src/extract.mjs` and `src/pdf-worker.mjs` (reading documents), `src/learn.mjs` (the learner), `src/ai.mjs` (the optional Claude call), `main.mjs`, `preload.cjs` and `ui/` (the desktop app).

## Known limits

- Installers are not code-signed. macOS and Windows warn on first open, and Windows 11 with Smart App Control on blocks unsigned apps.
- Windows: the logic was reviewed against Microsoft's documentation and the full test suite passes on Windows, macOS and Linux in this repository's automated checks, but day-to-day use on Windows is new. Please open an issue if something misbehaves.
- Linux: desktops with no tray area cannot show the tray icon. Matching on the download website needs the `getfattr` tool and a Chromium-based browser. On Ubuntu 24.04 the AppImage runs without Chromium's OS-level sandbox (the app only ever loads its own local page).
- There is no automatic update yet. Check the Releases page for new versions.
- If the sorted folder is on a drive that cannot hold a file's name (for example ":" on a USB stick), the file is saved under a cleaned-up name.

## License

MIT. See [LICENSE](LICENSE).
