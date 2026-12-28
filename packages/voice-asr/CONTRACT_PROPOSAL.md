# Voice ASR integration contract

`SpeakerTrackRouter.register` is called after `member.admitted` with the LiveKit participant identity, stable `memberId`, room session and epoch. Each provider event is passed to `router.ingest`; unknown identities return `null` and never enter command processing. Only same-epoch `turn.final` events are forwarded.

`TurnCommitController.process` receives routed events. Consumers subscribe through `onEvent` and map `turn.final` to the control-core command proposal hook with room/member/epoch metadata. `estop.voice_trigger` is an urgent signal and should invoke the control-core stop hook immediately. `turn.cancelled` must remove pending proposals. `roomClosed(consent)` purges in-memory transcript state unless all members consented to evaluation capture.
