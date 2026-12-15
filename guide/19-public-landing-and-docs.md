# Public landing page and `/docs`

Every Bydel instance serves two public entry pages at the root of its domain: a short landing page at `/` and this user guide at `/docs`. This page explains what visitors see and how admins control what is shown.

## The root landing page (`/`)

Visiting the root address of your instance (for example `https://mail.example.com/`) shows a short, static, script-free landing page containing:

- Your instance name (or a custom plain-text title up to 120 characters) and a short line of text (default: "Subscribe for updates or manage your email preferences.", up to 280 characters).
- A **Subscribe** button linking to the resolved project's `/subscribe` page.
- A **Manage** link opening `{p}/manage` (without a `?t=...` token, `/manage` shows an info page explaining how to open the personal preferences link at the bottom of any recent email, plus a link to subscribe).
- A **Docs** link to the built-in user guide at `/docs`.
- A permanent **"Built with Bydel"** footer (which also appears on hosted `/subscribe`, `/subscribe/confirm`, `/manage` and `/unsubscribe` pages).

### Project visibility

Projects are private by default. A project's name and subscribe link appear on `/` **only when an admin enables Show on public landing page** (`list_on_home`) under **Project → Settings**, and only while the project is active with public signup on. On a custom host mapped to a specific project, other projects are never listed so they stay private.

### Turning it off or customising it

In the admin UI, open **Instance** and expand **Advanced** at the bottom to reach **Public landing page**. From there you can:

- turn **Show public landing page at `/`** off (when off, `/` returns a `302` redirect to the resolved project's `/subscribe` page),
- set a custom **Title** and **Line of text**, and
- individually toggle the **Subscribe button**, **Manage subscription link** and **Docs link**.

The **"Built with Bydel"** footer is always shown.

## The built-in user guide (`/docs`)

Every Bydel instance serves this user guide at `/docs`, for example `https://mail.example.com/docs`.

- `/docs` is built from `guide/` into `public/docs/` and served from the running instance, so the documentation matches the version of Bydel you have deployed.
- `/docs` is included in Cloudflare's `assets.run_worker_first` and `public/_headers` with strict security headers (including `frame-ancestors 'none'` and `X-Content-Type-Options: nosniff`).
- `/docs` is served with `X-Robots-Tag: noindex, nofollow` by default so search engines do not index self-hosted copies of the guide.
- `/docs` is a reserved instance path (alongside `/health`, `/admin`, `/setup`, `/admin/cli-auth`, `/home.css` and `/api/webhooks/*`), so it never collides with a project slug or custom host route.
- On every fresh start, `./install.sh`, `npm run dev`, Node/Docker logs, the `/setup` sign-in step and a one-time notice in `/admin` point to `<your-instance-origin>/docs`, and a permanent **Docs** link stays in the admin sidebar.
- If you protect your admin paths with Cloudflare Access or a reverse proxy, you can leave `/docs` public or put it behind the same gate as `/admin` depending on whether you want visitors to read it.
