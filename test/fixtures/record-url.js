// Stands in for a browser in test/cli-open.test.js: writes the URL it was given to $URL_OUT.
require("fs").writeFileSync(process.env.URL_OUT, process.argv[2] || "");
