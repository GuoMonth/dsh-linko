# 0032 Native DSH Web plugin

English | [中文](0032-native-dsh-plugin.zh.md)

Status: accepted for the DSH Market release.

The `dsh-linko` node package owns the only DSH bundle. It depends on the existing bridge, Web inbox, and group packages. The bundle uses the bridge over the existing loopback API. Its Cordis fiber owns the tool registrations and the local listeners.

The personal DSH profile owns the managed SQLite database. Linko allocates loopback ports at startup and retains the database after bundle removal. A profile can instead connect to a configured standalone loopback node for paired delivery. The managed profile starts with an empty peer directory and leaves discovery inactive.

The bundle exposes message summaries, inspection, and uncommitted drafts. People record approvals and send messages through the Web inbox. The install targets a trusted personal profile because the calling session can share tool results with its model provider. The node's [action policy boundary](../specs/0008-action-policy-boundary.md) governs approval.
