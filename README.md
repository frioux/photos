# foolish photos

This is a personal photo hosting system, similar to Google Images or Apple Photos.

You can quickly view lots of images, by default in a timeline.  You can search
captions, faces, dates, and locations.

The source of truth is Dropbox, the thumbnails are generated via the Dropbox
API.  The thumbnail storage is in R2.  The actual interface is a PWA in a
Cloudflare worker.  Heavy compute tasks (like face detection) are farmed out to
a local machine with a GPU I have in my house that gets woken up via Wake on
LAN and then pulls in work.  The whole thing is free for me with 61k photos,
not including Dropbox which we have anyway.

## Free as in Puppy

This code is gifted into the public domain.  You are welcome to fork it and do
whatever you want, but I am not interested in any pull requests or added
features.  Hopefully it helps you or inspires you!
