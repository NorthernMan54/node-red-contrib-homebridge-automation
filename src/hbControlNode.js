const HbBaseNode = require('./hbBaseNode');
const debug = require('debug')('hapNodeRed:hbControlNode');

class HbControlNode extends HbBaseNode {
  constructor(config, RED) {
    super(config, RED);
  }

  async handleInput(message, send, done) {
    debug('handleInput', this.name, message.payload);

    if (!this.hbDevice) {
      this.handleWarning('HB not initialized');
      done('HB not initialized');
      return;
    }

    const isCamera = this.hbDevice.type === 'CameraRTPStreamManagement';

    // Is the payload a valid JSON object? ( typeof null is 'object' )

    if (!isCamera && (message.payload === null || typeof message.payload !== 'object')) {
      const validNames = Object.keys(this.hbDevice.values)
        .filter(key => key !== 'ConfiguredName')
        .join(', ');
      this.error(
        `Invalid payload. Expected JSON object, e.g., {"On":false, "Brightness":0}. Valid values: ${validNames}`
      );
      this.status({ text: 'Invalid payload', shape: 'ring', fill: 'red' });
      done();
      return;
    }

    // Validate payload, a camera ignores it and always sends an image
    if (!isCamera) {
      const keysToKeep = Object.keys(this.hbDevice.values);

      Object.keys(message.payload).forEach(key => {
        if (!keysToKeep.includes(key)) {
          this.handleWarning(`Unhandled Characteristic '${key}'`);
          delete message.payload[key];
        }
      });
    }

    const results = [];
    let fill = 'green';
    let shape = 'dot';

    try {
      if (isCamera) {
        // Handle CameraRTPStreamManagement
        const cameraPayload = {
          "resource-type": "image",
          "image-width": 1920,
          "image-height": 1080
        };

        const result = await this.hbDevice.getResource(cameraPayload);

        if (!result) {
          const error = `No image received from ${this.name}`;
          this.handleError(error, 'No image');
          done(error);
          return;
        }

        message = { ...message, ...this.createMessage(this.hbDevice), payload: result };
        send(message);
        results.push({ Received: result.length });
      } else {
        // Handle other characteristics
        try {
          // debug('Setting value for', message.payload);
          const values = filterIfOff(message.payload);
          const result = await this.hbDevice.setCharacteristicsByTypes(values);
          // debug('Result', result.values);
          // There is no result when the write was accepted, but reading the values back failed
          results.push(result ? result.values : values);
        } catch (error) {
          this.error(`${error.message} for ${JSON.stringify(message.payload)}`);
          results.push({ Error: `${error.message} for ${JSON.stringify(message.payload)}` });
          fill = 'red';
          shape = 'ring';
        }
      }

      // Update status
      const statusText = this.statusText(JSON.stringify(Object.assign({}, ...results)));
      this.status({ text: statusText, shape, fill });
      done();
    } catch (error) {
      this.handleError(error, 'Unhandled error');
      done(`Unhandled error: ${error.message}`);
    }
  }
}

function filterIfOff(payload) {
  if (payload.On === 0 || payload.On === false) {
    return { On: payload.On }; // Only keep "On"
  }
  return payload; // Pass as is
}

module.exports = HbControlNode;
