# Publishing static sites

A *site* publishes a page and everything below it as static HTML: one file per page, the media the pages use, a
search index that runs in the visitor's browser, a sitemap and redirects for pages that were renamed or moved. The
result loads nothing from other hosts, so it works behind a strict Content Security Policy.

Administrators set up sites in the administration under *Publishing*. Everybody who may see a page sees, in the page's
menu, its public address or the reason why it is not published; people who may edit it can publish it at once.

A site can have a logo, shown before its name, and an icon for the browser's tab. Both are stored with the start page,
so choosing them needs the right to edit that page. Without an icon the pages say so, and browsers do not ask for
`/favicon.ico`.

A new site has *Hide from search engines* switched on: search engines are asked not to list it until you switch it
off.

## How a site stays current

- Every change that can show on a site raises a counter of the site: content, title, icon, "link only", moves into and
  out of the tree, deletion and restore (also of a page above the start page, and of the whole space), permission
  changes, properties of database rows, views and property settings. The changes are read from the stored events, so a
  change is not lost when the server stops at the wrong moment.
- Changes are combined: a run starts once the site has been quiet for `PUBLISH_DELAY_SECONDS` (5 by default), but
  during constant editing at the latest `PUBLISH_MAX_DELAY_SECONDS` (60) after the first change. There is no approval
  step.
- Only one run per site is active at a time, also across several server processes. A run that was cut off by a crash
  is recognised by the next run and repeated.
- A run reads the whole site in one consistent state, renders it in a worker thread (so that live editing is not
  slowed down) and uploads only files whose checksum changed. Every file goes up under a temporary name and is then
  renamed over the old one: first media, then pages, then navigation and the search index; removed pages go last.
- The target keeps an encrypted list of its files with checksums (`.twigpage-manifest.json`). It is the only record of what lies
  there, so a run that was cut off is finished by the next one, and a new or emptied target simply gets everything.
  *Publish everything again* in the site's menu uploads every file, for example after somebody changed files on the
  server by hand.
- Files are read from storage once and kept on the server's disk by checksum (`PUBLISH_CACHE_FOLDER`), so a run after a
  small change does not load every image again. Images are published as they are, without conversion.
- Network failures are tried again twice in the same run, after `PUBLISH_RETRY_SECONDS` and three times as long. If the
  target stays unreachable, the run fails and the server tries again later with growing pauses (up to one hour). Other
  failures (changed host key, refused sign-in, no space) wait for the next change or for a person, except when pages are
  still online that should not be: then the server keeps trying as well.
- When publishing fails, every administrator gets a notification: one for a series of failures, not one for each
  attempt. The next one comes only after a run has succeeded in between.
- The list of sites shows how the last run went: when it was published, or that it failed, with the error.
- Every run is listed with the number of pages, uploaded and removed files, warnings (with the page and the reason) and
  the error. Creating, changing and deleting a site is written to the audit log.
- Deleting a site can remove its files from the target too. Without that option the files stay where they are.
  Folders that removed files leave empty are removed as well, after a run and when a site is taken away; a folder
  that holds anything else stays.

## Taking a site or a page offline

A page goes offline with the next run once it is in the trash, gets its own permissions, becomes a template or leaves
the tree of the site.

**When the start page is gone, the whole site goes offline**: it is in the trash, alone or with a page above it, it was
made a template, or its space was deleted. The next run removes all files of the site from the target: exactly those
that its list there names (`.twigpage-manifest.json`), and at the end the list. Files that somebody else put into the
folder stay. The run succeeds with 0 pages and the reason as its note, and every administrator gets a notification.
The site keeps its settings. Once the page is restored, or another start page chosen, the next run publishes
everything again.

Moving the start page does not withdraw the site, and neither do own permissions on it: they count as the reference
then (see below). Both start a run, because they can change which pages belong to the site.

If the files cannot be removed, the run fails and says that files are still online although they should not be. The
server tries again with growing pauses until it works.

**A disabled site has no runs**, so nothing changes on its target: what is online stays online, also when the start page
goes to the trash. To take it offline, delete it together with its files, or move the start page to the trash and wait
for the run before you disable the site.

### Another target

When a site gets another target (another server, account or folder), the next run first publishes it there and then
removes its files from the old target. The dialog has a choice for that, *Remove the files at the old target*, which is
switched on; in the API it is `removeOldFiles`. Without it the files at the old target stay and Twigpage forgets them.

If the old target cannot be reached, the site is published at its new target all the same. The run notes what is still
online and why, the administrators are told once, and the list of sites shows the old target until its files are gone.
Twigpage keeps trying, with growing pauses, also for a disabled site. It uses the key and host key that the site had at
that target; on the same server and account the present ones. No other site can use the place until then. If the old
server does not exist any more, choose *Leave the files there* in the list of sites (`removeOldFiles: false`
without a new target in the API).

Deleting a site with its files empties the earlier targets too. If one of them cannot be reached, the site is not
deleted and the message names it.

## What is left out, and why

A published site is public. It contains only what readers of the site are meant to see:

| Left out | Why |
|---|---|
| Pages with their own permissions, and everything below them | Own permissions mean "not for everybody who reads the rest". When the start page itself has own permissions, those count as the reference instead. |
| Pages in the trash and templates | Not finished content. |
| Comments, names of editors, "created by" and "edited by" columns | They are about the work on a page, not its content. |
| Properties marked *internal* | That is what the flag is for. Rollups of internal properties are left out as well. |
| Titles and addresses of pages that are not published | A mention of such a page becomes the neutral text "a page that is not published"; a link to it keeps its text but loses the target. Relations to such pages and their share in rollups are left out. |
| Properties of database rows on the row's own page | A row page shows its content, not the property list above it. Properties are often for the team's own work (status, owner, effort), and a property that is not marked internal is still easily forgotten. A database view placed in a page shows the columns that view chooses. |
| Covers that are images on other hosts | The site loads nothing from elsewhere. Built-in gradients and uploaded images are shown. |
| Link-only pages, everywhere but on themselves | They are published and reachable by their address, but nothing on the site tells about them. See below. |

### Link-only pages

A page with the setting *link only*, and everything below it, is on the site for those who have its address. It is in
no navigation, search index, sitemap, list of pages below, database view, relation or rollup. In the text of other
pages it counts like a page that is not published: a mention becomes the same neutral text, a link keeps its text and
loses the target, and a view of a link-only database is left out with a warning in the list of runs.

- **Pages of the same link-only part may refer to each other**: the link-only page at the top and all pages below it
  link to each other by title, and a link-only database shows its rows on its own page.
- A link-only page may link to ordinary pages. Search engines are asked not to list it (`noindex`).
- When a link-only page is renamed or moved, its old addresses still lead to the new one, but the redirect does not say
  the title.
- The footer of the site stands on every page, so `page:` links to link-only pages are left out there as well. To link
  to such a page from the footer or from another page on purpose, write its full public address.
- The rule covers links of the wiki itself. What an author types as plain text stays as it is.
- The list of files on the target (`.twigpage-manifest.json`) names every file, so it is encrypted with the master key.

Links between pages of the site work whatever form the author used: a link made in the editor, a pasted address of the
wiki (with any title in it) or a `/p/<id>` link from Markdown. They lead to the address on the site, not into the wiki.

Database views inside pages are shown as tables with the filter and sorting of the view, as an anonymous reader sees
them: a filter for "me" matches nobody. Person properties show names when they are not internal; mentions of people
in the text show their names, as the author wrote them.

## Setting up an SFTP target

1. **An account for the site.** On the web server, create an account that may only use SFTP and only reach the site's
   folder. With OpenSSH:

   ```
   # /etc/ssh/sshd_config
   Match User publisher
       ChrootDirectory /srv/www/%u
       ForceCommand internal-sftp
       AllowTcpForwarding no
       X11Forwarding no
       PasswordAuthentication no
   ```

   The chroot folder (`/srv/www/publisher`) must belong to root and must not be writable by the account; create the
   site folder below it (`/srv/www/publisher/site`) and give the account write permission there. The target's path is
   then `/site`.

2. **The key.** When you create the site, Twigpage makes a key pair and shows the public half. Put that line into
   `~publisher/.ssh/authorized_keys`, or into the file your `AuthorizedKeysFile` points to for chrooted accounts. You can
   give your own private key instead (OpenSSH or PEM format, without passphrase). The private key is stored encrypted
   with the master key and never shown again. *New key* in the site's menu makes a new pair; changing the target or the
   key keeps everything else.

   With a key that Twigpage made, the site is not published at once: the server does not know the key yet. Put it
   there, check the target (step 4) and choose *Publish now*. A change to a page of the site, or to its settings,
   starts a run as well. With your own key, the first run starts when you create the site.

3. **The host key.** Twigpage refuses a server whose host key is not the one you entered, before it sends anything.
   *Read host key* shows the fingerprint the server presents. Compare it with the fingerprint the server's operator
   gives you, through another channel:

   ```
   ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub
   ```

   Only accept it when both are the same. If a run later fails with "The host key of the server has changed", find out
   why before you enter the new key.

4. **Check.** *Test target* connects with the site's key, writes, reads and removes a small test file. It changes
   nothing else.

5. **Servers in your own network.** Like webhooks and imports, SFTP targets are refused when the host resolves to a
   private, loopback, link-local or other reserved address (also in its IPv6 forms), so that the server cannot be used
   to reach internal services. If the web server is in your own network, add its name, address or range to
   `OUTBOUND_ALLOW` (see [configuration](configuration.md)). Twigpage connects to the address it checked, not to the
   name again.

## Setting up a folder target

`PUBLISH_FOLDER` names a folder on the Twigpage server. A folder target is a path below it, for example `handbook`; it
cannot leave that folder (no `..`, and symbolic links that lead outside are refused). This is meant for tests and for a
web server that shares a volume with Twigpage.

## Web server

The site works from any static web server. With the default patterns a page is written as
`Getting-started-0123456789abcdef0123456789abcdef.html` and linked without `.html`, so the server should try the
`.html` file for an address without one. The site loads no external resources and needs no inline script or style, so
the policy can be strict; the search needs WebAssembly, hence `'wasm-unsafe-eval'`.

Example for nginx:

```nginx
server {
    listen 443 ssl;
    server_name docs.example.com;
    root /srv/www/publisher/site;
    # Redirects name only the path: TLS usually ends in a proxy in front of this server.
    absolute_redirect off;

    # Clean addresses: /guides/setup serves guides/setup.html, and / the start page.
    location / {
        try_files $uri $uri.html $uri/index.html @slash;
    }
    # /guides/ leads to /guides. Every other address, also a folder without a page, gets the site's 404 page.
    location @slash {
        rewrite ^(.+)/$ $1 permanent;
        return 404;
    }
    error_page 404 /404.html;

    # Uploads are written under a temporary name first; never serve those, nor the list of files.
    location ~ (\.tp-upload$|^/\.twigpage-) {
        return 404;
    }

    add_header Content-Security-Policy "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; media-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'" always;
    add_header X-Content-Type-Options nosniff always;
    add_header Referrer-Policy strict-origin-when-cross-origin always;

    # Assets and media have the checksum in their name and never change.
    location ~ ^/(assets|media)/ {
        try_files $uri =404;
        add_header Cache-Control "public, max-age=31536000, immutable";
        add_header Content-Security-Policy "default-src 'none'; style-src 'self'; font-src 'self'; img-src 'self' data:" always;
        add_header X-Content-Type-Options nosniff always;
    }
}
```

The example fits every file pattern in the table below. With `{path}.html`, a page with pages below it has a file and a
folder of the same name (`guides.html` and `guides/`): `/guides/` is sent on to `/guides`. With `{path}/index.html`
the links end in a slash, and `$uri/index.html` serves them without a redirect. A folder without a page answers with
the site's 404 page, not with nginx's "403 Forbidden". Do not add `$uri/` to `try_files`: nginx would then answer for
the folder itself, and refuse it.

Files that a browser could run (for example HTML or SVG with script) are published with the extension `.bin`, which
servers deliver as `application/octet-stream`, so they are downloaded instead of opened on the site's origin.

## Addresses

*File pattern* and *link pattern* decide where a page lies and how it is linked. Placeholders:

| Placeholder | Value |
|---|---|
| `{title}` | The title with its case kept; everything but ASCII letters and digits becomes a dash, e.g. `Getting-started`. At most 150 characters. A title without letters or digits leaves nothing, together with one dash next to it in the pattern. |
| `{slug}` | The title in lower case with dashes, e.g. `getting-started` |
| `{path}` | Slugs of all pages above it and of the page, e.g. `guides/getting-started` |
| `{id}` | The page id without dashes; never changes |
| `{sourceId}` | The id in the system the page was imported from (without dashes when it has the usual 32 hex digits), else `{id}` |

| File pattern | Link pattern | Addresses |
|---|---|---|
| `{title}-{sourceId}.html` | `{title}-{sourceId}` | The default. Title and id, e.g. `Getting-started-0123456789abcdef0123456789abcdef`; needs `try_files` as above |
| `{path}.html` | `{path}` | Readable, follow the tree; needs `try_files` as above |
| `{path}/index.html` | `{path}/` | Readable, works on any static server without configuration |
| `p/{id}.html` | `p/{id}` | Never change, even when pages are renamed or moved |
| `{sourceId}.html` | `{sourceId}` | Keep the addresses of a site the pages were imported from |

With the default, the id in the address is what never changes: it stays the same when a page is renamed or moved, and
imported pages keep the id of the system they came from. The title in front of it follows the page. When it changes,
the page gets a new address, and the old one stays as a redirect page.

The start page is always `index.html`. When two pages would get the same address, the one that had it before keeps
it and the other gets `-2`. Every address a page ever had stays as a small redirect page to the current one, unless
another page lives there now.

### Addresses where the id is the key

Links that must keep working for years, such as links printed in manuals, can rely on the id alone. Let the files
carry only the id and let the web server find the file from the id at the end of the address:

| File pattern | Link pattern |
|---|---|
| `p/{sourceId}.html` | `{title}-{sourceId}` |

```nginx
# The id at the end of an address says which page it is; the title before it is for people.
location ~ "([0-9a-f]{32})/?$" {
    default_type text/html;
    try_files /p/$1.html =404;
}
location ^~ /p/ { internal; }
```

Put both blocks into the `server` block of the example above, below the block for assets and media, so that a file
there is never taken for a page.

- **What it gives:** an old link with an earlier title, a link with any other text before the id, and the id alone
  all open the page. The files never move when a title changes, so no redirect pages are needed. Links on the site and
  the canonical address use the current title.
- **What it costs:** it needs a web server with such a rule; a plain static server finds no page at the link. The rule
  only knows ids of 32 hex digits: `{sourceId}` has that form for pages made in Twigpage and for pages imported with
  such ids. If your pages come from a system with other ids, use `{id}` in both patterns.
