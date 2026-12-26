// Streams of Node.js for the browser, with the one call that readable-stream lacks:
// Watch and Log read the body of a response with it.
import { Readable as Base } from "readable-stream";

export * from "readable-stream";

export class Readable extends Base {
  static fromWeb(body) {
    const reader = body.getReader();
    return new Base({
      read() {
        reader.read().then(({ done, value }) => this.push(done ? null : value), (err) => this.destroy(err));
      },
      destroy(err, done) {
        reader.cancel(err).then(() => done(err), () => done(err));
      },
    });
  }
}
