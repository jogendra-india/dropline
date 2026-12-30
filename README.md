# Dropline

Send logs and files from a computer you are troubleshooting straight to the
computer where your coding agent runs. There is no server in between.

- **The page** (`index.html`, on GitHub Pages) asks for an endpoint and a code,
  then takes pasted text and files. It also shows messages and commands sent back.
- **The receiver** (`dropline.mjs`, Node 18+, no dependencies) runs next to the
  agent, saves what arrives, and prints one line for each new item.

## Use

On the receiving computer:

```
node dropline.mjs start          # prints the endpoint, the code and a ready link
node dropline.mjs watch          # one line per new item; give this to the agent
node dropline.mjs say "Thanks, now send the older log"
node dropline.mjs say --command "Get-Service | Out-File services.txt"
node dropline.mjs stop
```

On the other computer, open the page, enter the endpoint and the code, and
paste or drop. `start --resume` brings the last session back with the same code;
an upload that was cut off carries on where it stopped.

## When the browser blocks it

The page is on https and the receiver is on a plain local address. Current Chrome
and Edge allow that after asking once for local network access: choose **Allow**.
If the browser is older, or has no internet, open `http://<endpoint>/` instead.
The receiver serves the same page.

## What to know

- Local traffic is not encrypted. Use it on a network you trust, or give the
  page an https endpoint.
- Every session has a new 8-character code. Ten wrong codes block an address for
  five minutes, and a session ends after 12 hours.
- Received files stay in `~/.dropline/<session>/inbox` until you delete them.
- The page never runs anything. Commands are only shown, with a Copy button.
- To host the page elsewhere, set `DROPLINE_ORIGINS` to that site's origin.

Tests: `node --test`
