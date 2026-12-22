# What to look for in review

Always important, if the change could lead to:

- A person receiving the same message twice, or a message meant for someone else.
- Sending above Meta's limits, outside the allowed messaging window, or bypassing the queue.
- A webhook, cron or office route that accepts a request without checking its signature or secret.
- One workspace reading or changing another workspace's data.
- An access token stored unencrypted, logged, or returned to the browser.
- Private deployment details committed to this public repo.

Give a file and line for each finding, and the input that triggers it. If a pattern is wrong in one place, look for the
others. Style is a nit: five at most. Skip lockfiles and anything CI already checks.
