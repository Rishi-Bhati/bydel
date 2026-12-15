# Public landing page and `/docs`

Every Bydel instance serves two public entry pages at the root of its domain: a short landing page at `/` and this user guide at `/docs`. This page explains what visitors see and how admins control what is shown.

## The root landing page (`/`)

Visiting the root address of your instance (for example `https://mail.example.com/`) shows a short, clean landing page containing:

- **Subscribe** links to join your public newsletters.
- **Manage** links so existing subscribers can find their preferences.
- A **Docs** link to the built-in user guide at `/docs`.
- A **"Built with Bydel"** footer.

### Project visibility

Project names appear on `/` **only for projects marked public**. Private or internal projects are never listed on the landing page, so you can host private product lists alongside public newsletters on the same instance without exposing their names.

### Turning it off or customising it

In the admin UI, go to **Instance → Settings → Advanced → Public landing page**. From there you can:

- turn the landing page off completely if you prefer `/` not to show a public directory, or
- customise the wording and details shown on the page.

## The built-in user guide (`/docs`)

Every Bydel instance serves this user guide at `/docs`, for example `https://mail.example.com/docs`.

- `/docs` is always served from the running instance, so the documentation matches the version of Bydel you have deployed.
- `/docs` is a reserved instance path (alongside `/health`, `/admin`, `/setup`, `/admin/cli-auth` and `/api/webhooks/*`), so it never collides with a project slug or custom host route.
- If you protect your admin paths with Cloudflare Access or a reverse proxy, you can leave `/docs` public or put it behind the same gate as `/admin` depending on whether you want visitors to read it.
