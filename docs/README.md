# Anywhere Code documentation

English | [中文](README.zh.md)

This directory contains the public product guides, architecture notes and verification references.

## Start here

- [Product startup](guide/app-startup.md) explains local and packaged startup.
- [Device guides](guide/https-devices.md) and [SSH devices](guide/ssh-devices.md) explain device setup.
- [Windows start guide](guide/windows-start-guide.md) explains building and starting from source on Windows x64.
- [Browser scripting](guide/browser-script-api.md) documents the browser tool surface.
- [Dynamic workbench](guide/dynamic-workbench.md) and [Side Chat](guide/side-chat.md) explain the right-hand workbench and the side-chat interaction.
- [Input and Markdown reference syntax](guide/input-reference-syntax.md) explains the `@` reference syntax in the composer.
- [Desktop KV storage contract](guide/desktop-storage.md) explains how themes, drafts and open-file history are stored.
- [Architecture](architecture/skeleton-sdk-boundary.md) explains the data and rendering boundaries.
- [Skeleton data model](architecture/skeleton-data-model.md) and [Skeleton entry lifecycle](architecture/skeleton-entry-lifecycle.md) explain the skeleton's data structures and entry lifecycle.
- [Engine configuration](reference/engine-configuration.md) describes the product-to-engine connection.
- [Verification](reference/verification.md) lists the supported product checks.

To take part in development, see the [contributing guide](../CONTRIBUTING.md).

The engine contract is maintained in the sibling `anywhere-harness` repository. Product documentation describes the product's responsibilities and links to the engine contract where needed.
