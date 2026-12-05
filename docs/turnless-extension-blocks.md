# Turnless extension blocks

An extension describes its screens as JSON blocks, and Turnless draws them natively. The phone draws them now; the desktop comes later. ActAs is the first extension.

The phone never holds an extension's key. It asks the Turnless server on the Mac, the server asks the desktop's custody, and custody calls the extension with its own key. Turnless never logs or traces form input. Its record of each call keeps only the extension id, screen id, action name, outcome, HTTP status and the extension's error code.

## Routes (ActAs)

Custody calls exactly these three routes, with the management key, over native HTTPS:

| Route | Body | Reply |
|---|---|---|
| `GET /api/v1/turnless/extension` | none | Manifest |
| `POST /api/v1/turnless/screen` | `{ "screen": string, "params"?: { [name]: string } }` | Screen |
| `POST /api/v1/turnless/action` | `{ "action": string, "input": { [name]: string } }` | Action reply |

None of the routes send an `ownerId`. ActAs takes the workspace from the management key.

A refusal is any non-2xx status, in ActAs's normal shape: `{ "error": { "code": "unknown_screen", "message": "…" } }`. Codes include `unknown_screen`, `unknown_action`, `invalid_request` and the `/vault/new` codes; a code must match `^[a-z][a-z0-9_]{0,31}$`. Turnless shows the message and the code, as "message (code)": in the "Not saved" block for an action, or as an error line for a screen. Its record keeps the code only.

## Version

The manifest and every screen carry `"version": 1`. Turnless skips anything with a newer version than it knows: a newer manifest shows "Needs a newer Turnless" in place of the extension, and a newer screen shows only that line, muted. A missing or malformed version is unreadable.

## Manifest

```json
{
  "version": 1,
  "id": "actas",
  "name": "ActAs",
  "home": "keys",
  "screens": [
    { "id": "keys", "title": "Keys" },
    { "id": "key", "title": "Key" },
    { "id": "add-secret", "title": "Add secret" }
  ]
}
```

- `id`: `^[a-z][a-z0-9-]{0,31}$`.
- `name`: up to 40 characters.
- `home`: the screen id Turnless opens when the extension is tapped.
- `screens`: up to 50 screens, named under the extension, for example "ActAs › Add secret". Screen ids match `^[a-z][a-z0-9-]{0,63}$`.

## Screen

```json
{ "version": 1, "title": "Add secret", "blocks": [ ... ] }
```

ActAs's Keys list items open `{ "screen": "key", "params": { "id": "…" } }`; `key` is a metadata-only screen.

There are five block types:

| Block | Fields | What Turnless does |
|---|---|---|
| `text` | `text`, `tone?`: `muted` \| `error` \| `success` | Shows the text. |
| `search` | `param`, `placeholder?` | Shows a search field. Submitting reloads the screen with `params[param]` set to the query. |
| `list` | `items`: `[{ title, subtitle?, open?: { screen, params? } }]`, `empty?` | Shows the rows. A row with `open` opens that screen. `empty` shows when there are no items. |
| `form` | `fields`: `[{ name, label, kind, placeholder?, required?, max? }]`, `submit`: `{ label, action }` | Shows the fields and a submit button. `kind` is `text`, `secret` or `multiline`. Submitting sends the action with every field's value. |
| `button` | `label`, `open`: `{ screen, params? }` | Opens that screen. |

Each block is an object with a `type` field. Turnless skips any block with an unknown type and any block that doesn't match its shape.

## Action reply

```json
{ "outcome": "done", "message": "Saved to /new/20261102-3fa9", "open": { "screen": "keys" } }
```

- `done`: Turnless shows `message`, clears the form, then opens `open` if it is present. ActAs's `add-secret` replies like this and opens Keys.
- `refused`, or any failure (a non-2xx status, an unreadable reply, or no reply): Turnless keeps every value and shows a "Not saved" block with the reason and "Your value is still here; try again."

## Limits

Turnless refuses a whole screen that ActAs returns if it exceeds any of these:

- 64 KB of JSON
- 50 blocks
- 200 list items
- 2000 characters in any string

The 2000-character limit is for what ActAs returns. Input is capped by each form field's own `max` (Add secret's value is 65536, its note 500; a field without `max` gets 2000, and no field goes over 65536). Each param value, sent or returned, is at most 200 characters. A field `name` matches `^[a-z][a-zA-Z0-9_]{0,63}$`. Params and form input are strings only. A `secret` field uses secure entry with no autocorrect. Its value is never persisted or cached, and it is dropped once the action succeeds or the screen closes.

There are no HTML, URLs, images or scripts. Every string is shown as plain text.
