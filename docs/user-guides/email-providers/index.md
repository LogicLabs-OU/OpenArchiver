# Connecting Email Providers

Open Archiver can connect to a variety of email sources to ingest and archive your emails. This section provides guides for connecting to popular email providers.

Choose your provider from the list below to get started:

- [Google Workspace](./google-workspace.md)
- [Microsoft 365](./microsoft-365.md)
- [Generic IMAP Server](./imap.md)
- [JMAP](./jmap.md)
- [OAuth Mailbox (Outlook.com and personal accounts)](./oauth-mailbox.md)
- [EML Import](./eml.md)
- [PST Import](./pst.md)
- [Mbox Import](./mbox.md)
- [Merging Ingestion Sources](./merging-sources.md)

## What gets archived

### Drafts

Unsent drafts from live mailboxes — Google Workspace, Microsoft 365, IMAP and JMAP — are **not archived by default**. A draft is not a record of anything: it was never sent, and it changes every time its author touches it. Archiving one goes wrong in both directions, depending on the provider.

Google replaces the underlying message on every save, so each auto-save arrives as a new message with new identifiers. Archived, they accumulate: one email that is still being written can leave a dozen copies behind, plus one more when it is finally sent.

Some IMAP servers reuse the same Message-ID from the first draft through to the sent copy. A Message-ID match alone is not treated as proof of a duplicate: ingestion compares message content, so a changed sent version is retained instead of being discarded as the earlier draft.

Set `ARCHIVE_DRAFTS=true` if you need drafts kept. Providers that assign new identifiers to each auto-save, such as Google Workspace, can still produce multiple archived draft versions.

**File imports are not affected.** A PST, EML or mbox file is a snapshot you chose to hand over, and it is imported once rather than polled, so neither problem applies. Everything in the file is archived, drafts included, whatever `ARCHIVE_DRAFTS` is set to.

### Junk and Trash

Junk and Trash folders are excluded by default on IMAP and JMAP. Set `ALL_INCLUSIVE_ARCHIVE=true` to include them. This setting is separate from `ARCHIVE_DRAFTS` — asking for spam to be archived is not the same as asking for half-written messages.

### Selection rules

By default, an ingestion source archives everything it can reach. Selection rules let you narrow that down. You can leave out whole mailboxes, leave out folders, or leave out messages that carry certain tags.

To set them, open the ingestion source, expand **Advanced Options** and fill in the **Selection rules** fields. Each field has a tooltip that explains it. If you manage sources through the API, send the same rules in the `selectionRules` field when you create or update a source.

Rules apply from the next sync onwards. They never delete mail that is already in the archive. If you exclude a folder that has already been archived, the mail from that folder stays in the archive, and only new mail in that folder is left out.

#### Which rules each provider supports

The mailbox rules only appear for Google Workspace and Microsoft 365, because these are the only providers that archive more than one mailbox from a single source. The folder rules work for every provider. The tag rule only appears for Google Workspace and JMAP, because these are the only providers whose messages carry tags.

#### Writing patterns

Each rule is a list of patterns. In the form, put each pattern on its own line, like this:

```
*@old-domain.com
noreply@example.com
Archive/*
```

Patterns are separated by line breaks. Spaces inside a line are kept, because folder names such as `Junk Email` contain them. Spaces at the start and end of a line are removed, and empty lines are ignored.

If you set rules through the API, send each pattern as a separate item of a JSON array, for example `"exclude": ["*@old-domain.com", "noreply@example.com"]`.

Capital and small letters are treated the same, so `Info@Example.com` and `info@example.com` are the same pattern.

A plain pattern must match the whole name. For example, `info@example.com` matches only that one address.

An asterisk (`*`) stands for any number of characters, including none. A question mark (`?`) stands for exactly one character. For example, `*@contractors.example.com` matches every address at that domain, and `svc-?@example.com` matches `svc-1@example.com` but not `svc-12@example.com`.

The asterisk also matches the slash between folder names. This means `Archive/*` matches every folder inside `Archive`, at any depth, but it does not match the `Archive` folder itself. To cover both, write `Archive` on one line and `Archive/*` on the next.

For anything more complex, you can write a regular expression between two slashes. For example, `/^(noreply|bounce)\d*@/` matches addresses such as `noreply@example.com` and `bounce42@example.com`. Unlike a plain pattern, a regular expression only has to match part of the name, unless you anchor it with `^` and `$`.

Regular expressions are run with RE2, an engine that always finishes quickly, whatever the folder or address it is compared with. RE2 supports the usual syntax, but not lookahead (`(?=...)`, `(?!...)`), lookbehind or backreferences (`\1`). A pattern that uses them is refused when you save the source.

A pattern can be up to 200 characters long, and each list can hold up to 200 patterns. If a regular expression is not valid, the source is not saved, and the error message names the pattern.

#### How include and exclude work together

If an include list is empty, everything is included. If it has patterns, only what matches at least one of them is included.

An exclude pattern always wins. If a mailbox or folder matches both an include pattern and an exclude pattern, it is left out.

#### Choosing mailboxes

A mailbox pattern is compared with the main address of the mailbox and with every alias the directory lists for it. If any one of these addresses matches, the pattern matches the mailbox.

You can also skip mailboxes by type, using the **Skip mailboxes that are** checkboxes. These options only act on facts that Microsoft, Google or an administrator states directly. Open Archiver never guesses a type from the name of a mailbox or from its license. If a fact is not known, the mailbox is archived.

**Microsoft 365** offers four options.

- **Disabled** skips accounts that are disabled in Microsoft Entra ID, but only when Exchange reports the mailbox as belonging to a person. This matters because Microsoft 365 creates every shared, room and equipment mailbox with a disabled account. Without that check, ticking **Disabled** would also stop archiving all of those mailboxes.
- **Shared mailboxes**, **Room mailboxes** and **Equipment mailboxes** skip mailboxes of that type. The type comes from Exchange itself.

Reading the type requires the `MailboxSettings.Read` application permission on your app registration, as described in [Microsoft 365, Part 2](./microsoft-365.md#part-2-grant-api-permissions).

When you use any of these options, Open Archiver does not archive a mailbox until it knows the mailbox's type. Otherwise a shared mailbox could be archived in full during the first import and only be skipped afterwards. While a mailbox is waiting, the status message of the source says how many mailboxes are waiting. As soon as Exchange has reported the type, the mailbox is either skipped or archived from the beginning, like a new mailbox. If Exchange answers that it has no type for a mailbox, the mailbox is archived.

Open Archiver asks Exchange about no more than 200 mailboxes per sync. On a tenant with several thousand mailboxes, the first import is therefore spread over many syncs, because each sync can only release the next 200 mailboxes.

If the `MailboxSettings.Read` permission is missing, Exchange refuses to report any type. A source that uses these options then archives none of the affected mailboxes. The source shows the **Error** status, and its status message says that the permission is missing. Mailboxes that do not depend on a type are still archived as usual.

Open Archiver asks Exchange again at every sync. Once you have added the permission and granted admin consent, the next sync learns the first mailbox types, the source returns to **Active**, and the waiting mailboxes are archived over the following syncs. Microsoft can take a few minutes to apply a newly granted permission, so the first sync after granting it may still see the old state.

Each type that Exchange reports is kept for 7 days before Open Archiver asks again. If you convert a shared mailbox into a person's mailbox in Exchange, it can take up to a week before Open Archiver starts archiving it.

**Google Workspace** offers two options.

- **Suspended or archived** skips users who are suspended, or who have the Archived User status.
- **Shared mailboxes** skips mailboxes that an administrator has marked as shared on the **Seats** page. Google does not report mailbox types, so a mailbox is only treated as shared after someone has marked it.

On both providers, a choice made on the **Seats** page is respected. A mailbox marked there as a person is never skipped as shared, room or equipment. A mailbox marked there as shared is treated as shared when the provider reports no type for it.

After each sync, the status message of the source says how many mailboxes were skipped and why, for example: `3 mailboxes skipped by selection rules (2 excluded by pattern, 1 account disabled).` Skipped mailboxes still appear on the Seats page, and they keep any seat they already hold for mail that was archived before.

#### Choosing folders

A folder pattern is compared with the full path of the folder, such as `Inbox/Projects/2024`. Each folder is judged on its own path. Excluding `Inbox/Newsletters` therefore does not exclude the folders inside it. To leave those out as well, add `Inbox/Newsletters/*`.

On IMAP, the folder path is exactly what the mail server reports. Some servers separate folder names with a dot instead of a slash, as in `INBOX.Sent`. Write your patterns the way your server names its folders. The folder paths of mail that is already archived are shown on each email in the archive, which is a good place to check the exact spelling.

In a PST file, the folder path starts at the top folder of the file. Depending on how the file was exported, the inbox can therefore be called `Top of Personal Folders/Inbox` or similar instead of `Inbox`. A pattern such as `*/Inbox` covers both cases. This has not been checked against every Outlook version, so look at the path of one imported email if a rule does not match as expected.

Microsoft 365 does not leave out **Junk Email** and **Deleted Items** on its own. If you do not want to archive them, add `Junk Email`, `Deleted Items` and `Deleted Items/*` to the folders to exclude.

The rules cannot add back folders that Open Archiver leaves out for other reasons. Drafts, Junk and Trash stay excluded according to the `ARCHIVE_DRAFTS` and `ALL_INCLUSIVE_ARCHIVE` settings described above.

#### Gmail labels

Gmail does not have folders. It has labels, and a message can carry several of them. For Google Workspace sources, the folder patterns are therefore compared with the labels of each message. This includes the labels that Gmail adds itself, such as `INBOX`, `SENT`, `IMPORTANT` and `CATEGORY_PROMOTIONS`, as well as the labels your users create.

A message is left out if any of its labels matches an exclude pattern. If you fill in the include list, a message is only archived when at least one of its labels matches it. For example, an include list with `INBOX` and `SENT` archives mail that is in the inbox or was sent, and leaves out everything else.

For Google Workspace, **Folders to exclude** and **Tags to exclude** do exactly the same thing. Both are compared with every label of a message, so you can put your patterns in either box.

The folder that the archive shows for a Gmail message is built differently, and the rules do not use it. It is made from the message's own labels only, without Gmail's labels, joined with a slash. A message with the labels `Work` and `Receipts` is shown in the folder `Work/Receipts`, even though these are two separate labels. Write your patterns against the label names, not against that folder.

::: warning Labels are checked only once
Open Archiver looks at the labels of a Gmail message when it first archives the message, which is usually within one sync of the message's arrival. After that, the message is not checked again.

- If someone adds a label to a message after it has been archived, the message stays in the archive, even if the label matches an exclude pattern.
- If a message was skipped because none of its labels matched the include list, it is not archived later when someone adds a matching label. For example, with `Projects` in the include list, a message that is labelled `Projects` an hour after it arrives is never archived.
- Labels that change on their own, such as `UNREAD` and `STARRED`, are checked in the state they had at that moment. Excluding `UNREAD` would therefore skip every message that had not been read yet when it was archived.

Because of this, Gmail rules work best with labels that are present when a message arrives, such as `INBOX`, `SENT`, the `CATEGORY_` labels and labels that Gmail filters apply automatically.
:::

#### Tags

A message is left out if any of its tags matches one of the patterns under **Tags to exclude**. On a JMAP server, the tags of a message are the names of the other mailboxes it is filed in. In Gmail, the tags of a message are its labels, as described above.

#### Changing rules later

If you remove a mailbox from the excluded list, that mailbox is imported in full at the next sync, just like a new mailbox.

If you include a folder that was excluded before, what happens depends on the provider:

- On Microsoft 365 and IMAP, the folder is caught up at the next sync. A folder that was never archived is read in full. A folder that was archived before it was excluded continues from where it stopped.
- On Google Workspace and JMAP, Open Archiver follows the change history that the provider keeps. Messages that a rule left out earlier are not looked at again. To archive them after all, create a new source for the same account and merge it into this one. The new source reads everything once, and messages that are already in the archive are skipped.

PST, EML and mbox files are imported only once. For these sources, set the rules when you create the source, because changing them afterwards has no effect on a file that has already been imported.

If a message exists in two folders and only one of them is excluded, it is archived from the folder that is still included.
