// Draws row images at fractional pixel positions with WebGL. A row placed between two device
// pixels must blend each pixel with the one above it; doing that in linear light (rather than
// on sRGB values, as Canvas2D does) keeps text from looking lighter while scrolling.

/** A row image uploaded to the GPU, with its size in pixels for the cache budget. */
interface Texture {
	image: WebGLTexture;
	pixels: number;
	dirty?: { left: number; right: number };
}

/** The compiled shaders and their uniform locations. */
interface Program {
	image: WebGLProgram;
	viewport: WebGLUniformLocation | null;
	rows: WebGLUniformLocation | null;
}

// WebGL2 guarantees at least 16 fragment texture units, one per row image.
const batchSize = 16;

// Places each row's quad. The packed attributes are top, width, height, and fractional phase.
const vertex = `#version 300 es
uniform vec2 viewport;
uniform vec4 rows[${batchSize}];
flat out vec4 row;
flat out int imageIndex;
void main() {
    imageIndex = gl_InstanceID;
    row = rows[gl_InstanceID];
    vec2 corner = vec2(gl_VertexID & 1, gl_VertexID >> 1);
    // Leave fractional row boundaries to the native alpha compositor.
    vec2 pixel = vec2(corner.x * row.y, row.x + 1.0 + corner.y * (row.z - 1.0));
    gl_Position = vec4(pixel / viewport * vec2(2.0, -2.0) + vec2(-1.0, 1.0), 0.0, 1.0);
}`;

// Mixes each pixel with the one above it by `phase` (the fractional part of the row's top),
// in linear light, then encodes the result back to sRGB.
const fragment = `#version 300 es
precision highp float;
uniform sampler2D sources[${batchSize}];
uniform vec2 viewport;
flat in vec4 row;
flat in int imageIndex;
out vec4 color;
vec3 samplePixel(ivec2 pixel) {
    switch (imageIndex) {
${Array.from({ length: batchSize - 1 }, (_, i) => `        case ${i}: return texelFetch(sources[${i}], pixel, 0).rgb;`).join('\n')}
        default: return texelFetch(sources[${batchSize - 1}], pixel, 0).rgb;
    }
}
vec3 decode(vec3 value) {
    return mix(value / 12.92, pow((value + 0.055) / 1.055, vec3(2.4)), step(vec3(0.04045), value));
}
void main() {
    ivec2 pixel = ivec2(gl_FragCoord.x, viewport.y - gl_FragCoord.y - row.x);
    // Decode sRGB in the shader so Chromium uploads canvases GPU to GPU into plain RGBA8 textures.
    vec3 current = decode(samplePixel(pixel));
    vec3 previous = decode(samplePixel(pixel - ivec2(0, 1)));
    vec3 light = mix(current, previous, row.w);
    vec3 encoded = mix(12.92 * light, 1.055 * pow(light, vec3(1.0 / 2.4)) - 0.055,
                       step(vec3(0.0031308), light));
    color = vec4(encoded, 1.0);
}`;

/** Correct fractional opaque rows on the GPU, without CPU pixel transfers. */
export class LinearRowImages {
	private static readonly documents = new WeakMap<Document, LinearRowImages>();

	/** One shared instance per document, since WebGL contexts are limited. */
	static forDocument(document: Document): LinearRowImages {
		let rows = this.documents.get(document);
		if (!rows) {
			rows = new LinearRowImages(document);
			this.documents.set(document, rows);
		}
		return rows;
	}

	private readonly canvas: HTMLCanvasElement;
	private readonly gl: WebGL2RenderingContext | null;
	private readonly textures = new Map<HTMLCanvasElement, Texture>();
	private program?: Program;
	private cachedPixels = 0;
	private maxPixels = 0;
	private painted = false;
	private readonly batch = new Float32Array(batchSize * 4);
	private batchCount = 0;
	private unavailable = false;
	private pending: { source: HTMLCanvasElement; top: number }[] = [];

	private constructor(document: Document) {
		this.canvas = document.createElement('canvas');
		this.gl = this.canvas.getContext('webgl2', {
			alpha: true,
			antialias: false,
			depth: false,
			stencil: false,
			// Software WebGL is slower than native Canvas2D scrolling.
			failIfMajorPerformanceCaveat: true
		});
		this.canvas.addEventListener('webglcontextlost', (event) => {
			event.preventDefault();
			this.textures.clear();
			this.cachedPixels = 0;
			this.program = undefined;
		});
	}

	/** Start a frame of the given canvas size. Returns false when WebGL is unavailable. */
	begin(width: number, height: number): boolean {
		const gl = this.gl;
		if (!gl || gl.isContextLost() || this.unavailable) {
			return false;
		}
		this.program ??= this.createProgram(gl);
		if (!this.program) {
			this.unavailable = true;
			return false;
		}
		if (this.canvas.width !== width || this.canvas.height !== height) {
			this.canvas.width = width;
			this.canvas.height = height;
		}
		this.maxPixels = width * height * 2;
		this.painted = false;
		this.batchCount = 0;
		this.pending = [];
		return true;
	}

	/** Drop a changed row texture or accumulate the columns to upload next time it is used. */
	invalidate(source: HTMLCanvasElement, range?: { left: number; right: number }): void {
		const texture = this.textures.get(source);
		if (texture) {
			if (range) {
				const left = Math.min(range.left, texture.dirty?.left ?? source.width);
				const right = Math.min(
					source.width,
					Math.max(range.right, texture.dirty?.right ?? 0)
				);
				if (left > 0 || right < source.width) {
					if (left < right) {
						texture.dirty = { left, right };
					}
					return;
				}
			}
			this.gl!.deleteTexture(texture.image);
			this.textures.delete(source);
			this.cachedPixels -= texture.pixels;
		}
	}

	/** The texture of a row image, uploading it the first time. */
	private prepare(source: HTMLCanvasElement): WebGLTexture | undefined {
		const gl = this.gl!;
		let texture = this.textures.get(source);
		if (!texture) {
			const image = gl.createTexture();
			if (!image) {
				return;
			}
			gl.bindTexture(gl.TEXTURE_2D, image);
			gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
			gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
			gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
			gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
			gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, source);
			texture = { image, pixels: source.width * source.height };
			this.cachedPixels += texture.pixels;
		} else if (texture.dirty) {
			const { left, right } = texture.dirty;
			gl.bindTexture(gl.TEXTURE_2D, texture.image);
			if (left) {
				gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, left);
			}
			try {
				gl.texSubImage2D(
					gl.TEXTURE_2D,
					0,
					left,
					0,
					right - left,
					source.height,
					gl.RGBA,
					gl.UNSIGNED_BYTE,
					source
				);
			} finally {
				if (left) {
					gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, 0);
				}
			}
			texture.dirty = undefined;
		}
		// Refresh insertion order for a bounded LRU cache.
		this.textures.delete(source);
		this.textures.set(source, texture);
		return texture.image;
	}

	/** Queue a row image to draw at `top` (device pixels) in this frame. */
	paint(source: HTMLCanvasElement, top: number): void {
		this.pending.push({ source, top });
	}

	/** Draw one row; rows at whole-pixel positions are left to Canvas2D. */
	private paintRow(source: HTMLCanvasElement, top: number): void {
		const origin = Math.floor(top);
		const phase = top - origin;
		if (phase < 0.000001 || phase > 0.999999) {
			return;
		}
		const gl = this.gl!;
		gl.activeTexture(gl.TEXTURE0 + this.batchCount);
		const texture = this.prepare(source);
		if (!texture) {
			return;
		}
		if (!this.painted) {
			// Native-position rows already use Canvas2D. Upload only rows that
			// actually need fractional correction, including after gutter edits.
			gl.viewport(0, 0, this.canvas.width, this.canvas.height);
			gl.disable(gl.DITHER);
			gl.useProgram(this.program!.image);
			gl.uniform2f(this.program!.viewport, this.canvas.width, this.canvas.height);
			gl.clear(gl.COLOR_BUFFER_BIT);
		}
		gl.bindTexture(gl.TEXTURE_2D, texture);
		const offset = this.batchCount * 4;
		this.batch[offset] = origin;
		this.batch[offset + 1] = source.width;
		this.batch[offset + 2] = source.height;
		this.batch[offset + 3] = phase;
		this.painted = true;
		this.batchCount++;
		if (this.batchCount === batchSize) {
			this.drawBatch();
		}
	}

	private drawBatch(): void {
		if (this.batchCount) {
			const gl = this.gl!;
			gl.uniform4fv(this.program!.rows, this.batch, 0, this.batchCount * 4);
			gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, this.batchCount);
			this.batchCount = 0;
		}
	}

	/** Draw the queued rows and composite them onto the editor canvas, then trim the cache. */
	finish(context: CanvasRenderingContext2D, dpr: number, contentHeight: number): void {
		// Keep Canvas2D and WebGL work together instead of switching contexts per row.
		for (const { source, top } of this.pending) {
			this.paintRow(source, top);
		}
		this.drawBatch();
		if (this.painted) {
			context.save();
			context.beginPath();
			context.rect(0, 0, this.canvas.width / dpr, contentHeight);
			context.clip();
			// One GPU composite for the viewport, at integral physical coordinates.
			context.drawImage(this.canvas, 0, 0, this.canvas.width / dpr, this.canvas.height / dpr);
			context.restore();
		}
		// Retain two viewports, including during partial cursor repaints.
		// Scrolling through a large file must not accumulate GPU textures.
		for (const [source, texture] of this.textures) {
			if (this.cachedPixels <= this.maxPixels) {
				break;
			}
			this.gl!.deleteTexture(texture.image);
			this.textures.delete(source);
			this.cachedPixels -= texture.pixels;
		}
	}

	/** Compile the shaders; undefined when that fails. */
	private createProgram(gl: WebGL2RenderingContext): Program | undefined {
		const program = gl.createProgram();
		if (!program) {
			return;
		}
		for (const [type, code] of [
			[gl.VERTEX_SHADER, vertex],
			[gl.FRAGMENT_SHADER, fragment]
		] as const) {
			const shader = gl.createShader(type);
			if (!shader) {
				gl.deleteProgram(program);
				return;
			}
			gl.shaderSource(shader, code);
			gl.compileShader(shader);
			gl.attachShader(program, shader);
			gl.deleteShader(shader);
		}
		gl.linkProgram(program);
		if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
			gl.deleteProgram(program);
			return;
		}
		gl.useProgram(program);
		gl.uniform1iv(
			gl.getUniformLocation(program, 'sources[0]'),
			Int32Array.from({ length: batchSize }, (_, i) => i)
		);
		return {
			image: program,
			viewport: gl.getUniformLocation(program, 'viewport'),
			rows: gl.getUniformLocation(program, 'rows[0]')
		};
	}
}
