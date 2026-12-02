# 0025 Automatic MLS bootstrap

English | [中文](0025-automatic-mls-bootstrap.zh.md)

Accepted for the optional two- or three-device MLS experiment.

## Decision

Enable `mlsBootstrapCatchup` per participating device. Provision the Ed25519 device keys and explicit peer pairings, then import the authority's signed first roster. The coordinator pulls one OpenMLS KeyPackage from each signed invitee in device ID order. Invitees persist their packages until OpenMLS consumes them. The coordinator creates the group and saves the Welcome in the same transaction as the first MLS epoch.

An invitee pulls the Welcome from the coordinator through paired HTTPS. The exact signed head and the two device roles determine the artifact a peer can retrieve. The coordinator requests an invitee's KeyPackage, and the invitee requests the Welcome. Requests share the existing membership worker and retry budget.

## Consequences

An offline invitee delays creation until its package is available. The coordinator and invitees recover the same pending package or committed Welcome after a restart. Finish bootstrap on each participating device before progressing the signed roster. The initial artifact routes close when the roster advances. Continue using the local admin workflow for manual bootstrap. [Group specification](../specs/0004-group-chat-and-e2ee.md#automatic-mls-bootstrap) · [OpenMLS KeyPackages](https://book.openmls.tech/user_manual/create_key_package.html)
